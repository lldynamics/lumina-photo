#if targetEnvironment(simulator)
import AVFoundation
import CryptoKit

// The test app has a per-run bundle ID. Never open a real private album.
struct VaultPlaybackFixture: View {
    let badKey: Bool
    @State private var result = "正在加密合成视频"
    @State private var sample: URL?
    @State private var key = SymmetricKey(size: .bits256)

    var body: some View {
        ZStack {
            if let sample {
                SecureVideo(url: sample, key: key)
            } else {
                Text(result).accessibilityIdentifier("fixture.vault")
            }
        }
        .task {
            do { try await exercise() }
            catch { result = error.localizedDescription }
        }
    }

    private func exercise() async throws {
        guard let input = Bundle.main.url(forResource: "VaultPlayback", withExtension: "mp4") else {
            throw CocoaError(.fileNoSuchFile)
        }
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        let clip = try await Task.detached(priority: .userInitiated) { [key] in
            try VaultAlbum.prepare(dir)
            let album = try VaultAlbum.create("合成测试", in: dir, key: key)
            try VaultArchive.add(file: input, movie: true, to: album, key: key)
            guard let file = try album.files().first else { throw VaultFailure.empty }
            return file
        }.value
        if badKey {
            key = SymmetricKey(size: .bits256)
            sample = clip
            return
        }
        let reader = try VaultArchive.VideoReader(file: clip, key: key)
        let loader = VaultVideoLoader(reader: reader) {}
        defer { loader.stop() }
        guard reader.contentLength > 10 * 1024 * 1024 else { throw VaultFailure.format }
        let item = AVPlayerItem(asset: loader.asset())
        let player = AVPlayer(playerItem: item)
        defer { player.pause(); player.replaceCurrentItem(with: nil) }
        for _ in 0..<120 where item.status == .unknown {
            try await Task.sleep(for: .milliseconds(100))
        }
        guard item.status == .readyToPlay else { throw item.error ?? VaultFailure.format }
        for second in [10, 1, 11] {
            let time = CMTime(seconds: Double(second), preferredTimescale: 600)
            guard await player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero),
                  abs(player.currentTime().seconds - Double(second)) < 0.25 else { throw VaultFailure.format }
            player.play()
            for _ in 0..<60 where player.currentTime().seconds < Double(second) + 0.15 {
                try await Task.sleep(for: .milliseconds(100))
            }
            player.pause()
            guard item.status == .readyToPlay, player.currentTime().seconds >= Double(second) + 0.15 else {
                throw item.error ?? VaultFailure.format
            }
        }
        result = "跨分块播放与跳转通过"
    }
}
#endif
