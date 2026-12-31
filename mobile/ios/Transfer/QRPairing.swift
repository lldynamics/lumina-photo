import SwiftUI
import PhotosUI
import Photos
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

// MARK: - QR Pairing Scanner

final class QRScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onFound: ((String) -> Void)?
    private let session = AVCaptureSession()
    private let captureQueue = DispatchQueue(label: "Lumina.qr.capture", qos: .userInitiated)
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var hasDelivered = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else { return }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
        output.metadataObjectTypes = [.qr]

        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        previewLayer = preview

        let captureSession = session
        captureQueue.async {
            captureSession.startRunning()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    func stopScanning() {
        let captureSession = session
        captureQueue.async {
            if captureSession.isRunning { captureSession.stopRunning() }
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopScanning()
    }

    nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let code = obj.stringValue else { return }
        Task { @MainActor [weak self] in
            guard let self, !self.hasDelivered else { return }
            self.hasDelivered = true
            self.stopScanning()
            self.onFound?(code)
        }
    }
}

struct QRScannerView: UIViewControllerRepresentable {
    var onFound: (String) -> Void
    func makeUIViewController(context: Context) -> QRScannerController {
        let vc = QRScannerController()
        vc.onFound = onFound
        return vc
    }
    func updateUIViewController(_ uiViewController: QRScannerController, context: Context) {}
    static func dismantleUIViewController(_ uiViewController: QRScannerController, coordinator: ()) {
        uiViewController.stopScanning()
    }
}

struct QRPairingSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    var onGallery: (String) -> Void
    var onPaired: (PairingPayload) -> Void
    @State private var showHTTPS = false
    @State private var scannerID = UUID()
    @State private var cameraStatus = AVCaptureDevice.authorizationStatus(for: .video)

    private func scan(_ code: String) {
        guard pendingPair == nil else { return }
        feedback = ""
        showHTTPS = code.lowercased().contains("http:") || code.lowercased().contains("http%3a")
        if let payload = parsePairingString(code) {
            pendingPair = payload
        } else if !showHTTPS, let origin = GallerySession.parseScannedOrigin(code) {
            onGallery(origin)
            dismiss()
        } else {
            feedback = "请使用 Lumina 相册地址或有效的备份配对码。"
        }
    }
    @State private var pendingPair: PairingPayload?
    @State private var feedback = ""

    private var cameraAvailable: Bool {
        AVCaptureDevice.default(for: .video) != nil
    }

    var body: some View {
        NavigationStack {
            ScrollView {
              VStack(spacing: 16) {
                Text("用 Lumina 相册浏览照片或备份原件。扫码后会自动识别相册地址或接收端配对码，两项授权相互独立。")
                    .font(.callout).padding(.horizontal)
                if cameraAvailable {
                    switch cameraStatus {
                    case .authorized:
                        QRScannerView(onFound: scan)
                            .id(scannerID)
                            .frame(maxWidth: .infinity)
                            .frame(height: 320)
                            .clipShape(RoundedRectangle(cornerRadius: 16))
                            .padding(.horizontal)
                    case .notDetermined:
                        ProgressView("正在请求相机权限…")
                            .frame(maxWidth: .infinity)
                            .frame(height: 220)
                    default:
                        ContentUnavailableView {
                            Label("未授予相机权限", systemImage: "camera.fill")
                        } description: {
                            Text("请在系统设置中允许 Lumina 访问相机以扫描配对二维码，或直接从剪贴板导入。")
                        } actions: {
                            Button("前往系统设置") {
                                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                            }.buttonStyle(.bordered)
                        }
                    }
                } else {
                    ContentUnavailableView(
                        "当前设备无可用相机",
                        systemImage: "qrcode.viewfinder",
                        description: Text("模拟器不支持扫码，可复制配对链接（lumina://transfer?endpoint=...&token=...）或 JSON 后点击下方导入。")
                    )
                }

                Button {
                    scan(UIPasteboard.general.string ?? "")
                } label: {
                    Label("从剪贴板导入地址或配对码", systemImage: "doc.on.clipboard")
                }
                .galleryPrimaryAction()

                if !feedback.isEmpty {
                    Text(feedback).font(.footnote).foregroundStyle(.red).padding(.horizontal)
                }
                if showHTTPS { HTTPSHelp().padding(.horizontal) }
                if cameraAvailable && cameraStatus == .authorized && !feedback.isEmpty {
                    Button("重新扫码") { feedback = ""; showHTTPS = false; scannerID = UUID() }
                }
              }
            }
            .padding(.top)
            .navigationTitle("连接 NAS")
            .task {
                guard cameraAvailable, cameraStatus == .notDetermined else { return }
                let granted = await AVCaptureDevice.requestAccess(for: .video)
                cameraStatus = granted ? .authorized : AVCaptureDevice.authorizationStatus(for: .video)
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { cameraStatus = AVCaptureDevice.authorizationStatus(for: .video) }
            }
            .alert("确认连接这台接收器？", isPresented: Binding(get: { pendingPair != nil }, set: { if !$0 { pendingPair = nil } }), presenting: pendingPair) { payload in
                Button("连接") { onPaired(payload); dismiss() }
                Button("取消", role: .cancel) { pendingPair = nil; scannerID = UUID() }
            } message: { payload in Text("请核对接收照片的服务器地址。\n" + payload.endpoint) }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}
