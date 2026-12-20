import Combine
import Foundation
import Observation

@main @MainActor
enum MeterFixture {
    private final class Counter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        func increment() { lock.withLock { count += 1 } }
        var value: Int { lock.withLock { count } }
    }

    static func main() {
        let model = UploadModel()
        let changes = Counter(), samples = Counter(), observer = Counter()
        let gallery = model.objectWillChange.sink { _ in changes.increment() }
        let speed = model.meter.speedSampled.sink { _ in samples.increment() }
        withObservationTracking {
            _ = model.uploadedBytes
        } onChange: {
            observer.increment()
        }
        withExtendedLifetime((gallery, speed)) {
            model.progressTotal = 10000
            for n in 1...10000 {
                model.progressDone = n
                model.uploadedBytes = Int64(n) * 4096
                model.bytesPerSecond = Double(n)
                model.iCloudDownloadProgress = Double(n) / 10000
            }
            precondition(changes.value == 0 && samples.value == 10000 && observer.value == 1)
            precondition(model.progressDone == model.progressTotal && model.uploadedBytes == 40_960_000)
            model.running = true
            precondition(changes.value == 1)
        }
        print("Transfer meter: 10,000 chunk samples, observed progress, zero model-wide notifications, structural change delivered")
    }
}
