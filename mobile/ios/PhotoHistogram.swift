import Accelerate
import CoreGraphics
import Foundation
#if canImport(SwiftUI)
import SwiftUI
#endif
#if canImport(UIKit)
import UIKit
#endif

struct HistogramData: Sendable, Equatable {
    let bins: Int
    let red: [Double]
    let green: [Double]
    let blue: [Double]
    let luma: [Double]
    let shadowClipped: Bool
    let highlightClipped: Bool

    static func compute(cgImage: CGImage, maxEdge: Int = 192, bins: Int = 64) -> HistogramData? {
        guard cgImage.width > 0, cgImage.height > 0, bins > 0, 256 % bins == 0 else { return nil }
        let longest = max(cgImage.width, cgImage.height)
        let scale = min(1.0, Double(maxEdge) / Double(longest))
        let width = max(1, Int((Double(cgImage.width) * scale).rounded()))
        let height = max(1, Int((Double(cgImage.height) * scale).rounded()))
        let bytesPerRow = width * 4
        var pixels = [UInt8](repeating: 0, count: bytesPerRow * height)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        guard let ctx = CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else { return nil }
        ctx.interpolationQuality = .medium
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))

        var histA = [vImagePixelCount](repeating: 0, count: 256)
        var histR = [vImagePixelCount](repeating: 0, count: 256)
        var histG = [vImagePixelCount](repeating: 0, count: 256)
        var histB = [vImagePixelCount](repeating: 0, count: 256)
        var lumaRaw = [Double](repeating: 0, count: 256)

        let totalPixels = Double(width * height)
        guard totalPixels > 0 else { return nil }

        let vImageStatus: vImage_Error = pixels.withUnsafeMutableBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return kvImageNullPointerArgument }
            var src = vImage_Buffer(
                data: base,
                height: vImagePixelCount(height),
                width: vImagePixelCount(width),
                rowBytes: bytesPerRow
            )
            return histA.withUnsafeMutableBufferPointer { aPtr in
                histR.withUnsafeMutableBufferPointer { rPtr in
                    histG.withUnsafeMutableBufferPointer { gPtr in
                        histB.withUnsafeMutableBufferPointer { bPtr in
                            var ptrs: [UnsafeMutablePointer<vImagePixelCount>?] = [
                                aPtr.baseAddress, rPtr.baseAddress, gPtr.baseAddress, bPtr.baseAddress
                            ]
                            return ptrs.withUnsafeMutableBufferPointer { list in
                                vImageHistogramCalculation_ARGB8888(&src, list.baseAddress!, vImage_Flags(kvImageNoFlags))
                            }
                        }
                    }
                }
            }
        }
        guard vImageStatus == kvImageNoError else { return nil }

        // Compute Rec.709 luminance histogram directly from the small sampled buffer.
        var shadowCount = 0
        var highlightCount = 0
        var offset = 0
        while offset + 3 < pixels.count {
            let r = Double(pixels[offset + 1])
            let g = Double(pixels[offset + 2])
            let b = Double(pixels[offset + 3])
            let y = Int((0.2126 * r + 0.7152 * g + 0.0722 * b).rounded())
            let clamped = min(255, max(0, y))
            lumaRaw[clamped] += 1
            if clamped <= 3 { shadowCount += 1 }
            if clamped >= 252 { highlightCount += 1 }
            offset += 4
        }

        let groupSize = 256 / bins
        func downsample(_ input: [Double]) -> [Double] {
            var out = [Double](repeating: 0, count: bins)
            for i in 0..<bins {
                var sum = 0.0
                let base = i * groupSize
                for j in 0..<groupSize { sum += input[base + j] }
                out[i] = sum
            }
            return out
        }

        let rBins = downsample(histR.map(Double.init))
        let gBins = downsample(histG.map(Double.init))
        let bBins = downsample(histB.map(Double.init))
        let yBins = downsample(lumaRaw)

        // Normalize against the 97th-percentile interior peak so extreme black/white borders do not flatten midtones.
        let interiorPeak = [rBins, gBins, bBins, yBins]
            .flatMap { bins > 4 ? Array($0[1..<(bins - 1)]) : $0 }
            .max() ?? 1
        let absolutePeak = [rBins, gBins, bBins, yBins].flatMap { $0 }.max() ?? 1
        let scalePeak = max(1.0, interiorPeak > absolutePeak * 0.08 ? interiorPeak : absolutePeak)

        func normalize(_ values: [Double]) -> [Double] {
            values.map { min(1.0, max(0.0, $0 / scalePeak)) }
        }

        return HistogramData(
            bins: bins,
            red: normalize(rBins),
            green: normalize(gBins),
            blue: normalize(bBins),
            luma: normalize(yBins),
            shadowClipped: Double(shadowCount) / totalPixels > 0.025,
            highlightClipped: Double(highlightCount) / totalPixels > 0.025
        )
    }
}

#if canImport(UIKit) && canImport(SwiftUI)
extension HistogramData {
    static func compute(image: UIImage, maxEdge: Int = 192) -> HistogramData? {
        guard let cg = image.cgImage else { return nil }
        return compute(cgImage: cg, maxEdge: maxEdge)
    }
}

struct RGBHistogramView: View {
    let data: HistogramData
    var compact = false

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 4 : 6) {
            Canvas { context, size in
                guard size.width > 2, size.height > 2 else { return }
                let gridColor = Color.white.opacity(0.14)
                for step in [0.25, 0.5, 0.75] {
                    let x = size.width * step
                    var line = Path()
                    line.move(to: CGPoint(x: x, y: 0))
                    line.addLine(to: CGPoint(x: x, y: size.height))
                    context.stroke(line, with: .color(gridColor), lineWidth: 0.5)
                }
                drawCurve(data.red, in: size, context: &context,
                          fill: Color(red: 1.0, green: 0.28, blue: 0.30).opacity(0.36),
                          stroke: Color(red: 1.0, green: 0.38, blue: 0.38).opacity(0.85))
                drawCurve(data.green, in: size, context: &context,
                          fill: Color(red: 0.24, green: 0.85, blue: 0.46).opacity(0.34),
                          stroke: Color(red: 0.34, green: 0.90, blue: 0.54).opacity(0.85))
                drawCurve(data.blue, in: size, context: &context,
                          fill: Color(red: 0.26, green: 0.56, blue: 1.0).opacity(0.36),
                          stroke: Color(red: 0.40, green: 0.68, blue: 1.0).opacity(0.85))
                drawCurve(data.luma, in: size, context: &context,
                          fill: Color.white.opacity(0.14),
                          stroke: Color.white.opacity(0.75))
            }
            .frame(height: compact ? 54 : 84)
            .background(Color.black.opacity(compact ? 0.55 : 0.82), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.12), lineWidth: 0.6)
            }
            if !compact || data.shadowClipped || data.highlightClipped {
                HStack(spacing: 10) {
                    if data.shadowClipped {
                        Label("暗部溢出", systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.blue)
                    } else if !compact {
                        Text("暗部").foregroundStyle(.secondary)
                    }
                    Spacer()
                    if !compact {
                        Text("RGB / 亮度直方图").foregroundStyle(.secondary)
                        Spacer()
                    }
                    if data.highlightClipped {
                        Label("高光溢出", systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                    } else if !compact {
                        Text("高光").foregroundStyle(.secondary)
                    }
                }
                .font(.caption2.weight(.medium))
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("色彩直方图" + (data.shadowClipped ? "，暗部有溢出" : "") + (data.highlightClipped ? "，高光有溢出" : ""))
    }

    private func drawCurve(_ values: [Double], in size: CGSize, context: inout GraphicsContext, fill: Color, stroke: Color) {
        guard values.count >= 2 else { return }
        let stepX = size.width / CGFloat(values.count - 1)
        let topPad: CGFloat = 4
        let usableH = max(1, size.height - topPad)

        var strokePath = Path()
        for (idx, v) in values.enumerated() {
            let x = CGFloat(idx) * stepX
            let y = size.height - CGFloat(v) * usableH
            if idx == 0 {
                strokePath.move(to: CGPoint(x: x, y: y))
            } else {
                let prevX = CGFloat(idx - 1) * stepX
                let prevY = size.height - CGFloat(values[idx - 1]) * usableH
                let midX = (prevX + x) * 0.5
                strokePath.addCurve(to: CGPoint(x: x, y: y),
                                    control1: CGPoint(x: midX, y: prevY),
                                    control2: CGPoint(x: midX, y: y))
            }
        }
        var fillPath = strokePath
        fillPath.addLine(to: CGPoint(x: size.width, y: size.height))
        fillPath.addLine(to: CGPoint(x: 0, y: size.height))
        fillPath.closeSubpath()

        context.fill(fillPath, with: .color(fill))
        context.stroke(strokePath, with: .color(stroke), lineWidth: 1.0)
    }
}
#endif
