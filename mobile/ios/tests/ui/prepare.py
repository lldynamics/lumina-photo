"""Generate a disposable, unsignable-for-distribution simulator fixture with a unique ID.

No install, simctl, account, device selection or changes to the source checkout.
Pass a new output directory outside mobile/. Keep the generated bundle ID for
preflight and cleanup under the same managed simulator lock as test execution.
"""
from pathlib import Path
from shutil import copytree, ignore_patterns
import base64
import os
import subprocess
import sys
import uuid

here = Path(__file__).resolve().parent
src = here.parents[2]
dst = Path(sys.argv[1]).resolve()
if dst.exists() or src == dst or src in dst.parents:
    raise SystemExit("Specify a new directory outside mobile/")
# The host's optional copy queue should cover only the tree copy, never
# video synthesis, test preparation, compilation or device admission.
if len(sys.argv) == 3 and sys.argv[2] == "--copy-only":
    copytree(src, dst, ignore=ignore_patterns(".git", ".build", ".swiftpm", "build", "DerivedData", "xcuserdata", "node_modules", "project.xcworkspace"))
    raise SystemExit(0)
copy_runner = os.environ.get("LUMINA_COPY_RUNNER")
subprocess.run(([copy_runner, "--"] if copy_runner else []) +
               [sys.executable, "-B", str(Path(__file__).resolve()), str(dst), "--copy-only"], check=True)
bundle = "org.lumina.fixture.g" + uuid.uuid4().hex[:16]
(dst / "fixture.bundle").write_text(bundle + "\n")
for path in (dst / "ios").rglob("*"):
    if "tests" in path.relative_to(dst / "ios").parts or path.suffix not in (".swift", ".plist", ".entitlements"):
        continue
    original = path.read_text()
    updated = (original.replace("com.lumina.photo", bundle)
               .replace("com.jinfang.luminatransfer", bundle + ".transfer")
               .replace("com.jinfang.lumina", bundle + ".gallery")
               .replace("luminagallery", "fixture" + bundle.rsplit(".", 1)[-1]))
    if original != updated:
        path.write_text(updated)

# Intercept the fixture-only synthetic.invalid origin inside this build.
# Real cross-language traffic is covered separately by gallery-http.mjs.
api = dst / "ios/Core/Network/GalleryConnection.swift"
configuration = "let config = URLSessionConfiguration.ephemeral"
assert api.read_text().count(configuration) == 1
api.write_text(api.read_text().replace(configuration, configuration + "\n        config.protocolClasses = [FixtureRequests.self]"))
app = dst / "ios/App/LuminaTransferApp.swift"
entry = "WindowGroup { GalleryRoot() }"
assert app.read_text().count(entry) == 1
def combined_source(*names):
    # Keep file-private helpers in the same translation unit in the disposable project.
    return "\n".join((here / name).read_text() for name in names)


fixture = combined_source("FixtureRequests.swift", "Fixture.swift", "RetentionFixture.swift", "VaultPlaybackFixture.swift")
# Generate silent video only for this disposable build. Other UI suites
# can still be prepared on a Mac without the server's FFmpeg dependency.
ffmpeg = src.parent / "server/node_modules/ffmpeg-static/ffmpeg"
if ffmpeg.is_file():
    # CBR padding places the final keyframes beyond the old 8 MiB read limit.
    subprocess.run([str(ffmpeg), "-nostdin", "-v", "error", "-f", "lavfi",
        "-i", "testsrc2=size=192x128:rate=10", "-t", "12", "-an", "-c:v", "libx264",
        "-threads", "1", "-g", "10", "-x264-params", "nal-hrd=cbr", "-b:v", "8M",
        "-minrate", "8M", "-maxrate", "8M", "-bufsize", "4M", "-movflags", "+faststart",
        str(dst / "VaultPlayback.mp4")], check=True)
    clip = subprocess.check_output([str(ffmpeg), "-nostdin", "-v", "error", "-f", "lavfi",
        "-i", "testsrc2=size=128x96:rate=5", "-t", "12", "-an", "-c:v", "libx264",
        "-g", "10", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"])
    fixture = fixture.replace("static let clip = Data()", 'static let clip = Data(base64Encoded: "' +
                              base64.b64encode(clip).decode() + '")!')
app.write_text(app.read_text().replace(entry, "WindowGroup { FixtureEntry() }") + "\n" + fixture)
(dst / "GalleryUITests.swift").write_text(combined_source(
    "GalleryUITests.swift", "ViewerUITests.swift", "OrganizingUITests.swift",
))
pr = dst / "LuminaTransfer.xcodeproj"
s = (pr / "project.pbxproj").read_text().replace("com.lumina.photo", bundle)
assert s.count("targets = (1000") == 1
for marker, child in (
    ("targets = (", "CC0000000000000000000001"),
    ("100000000000000000000003 = {isa = PBXGroup; children = (", "CC0000000000000000000002"),
    ("100000000000000000000004 = {isa = PBXGroup; children = (", "CC0000000000000000000003"),
):
    assert s.count(marker) == 1, marker
    s = s.replace(marker, marker + child + ", ")
extra="""
CC0000000000000000000001 = {isa = PBXNativeTarget; buildConfigurationList = CC0000000000000000000004; buildPhases = (CC0000000000000000000005); buildRules = (); dependencies = (CC0000000000000000000006); name = GalleryUITests; productName = GalleryUITests; productReference = CC0000000000000000000003; productType = "com.apple.product-type.bundle.ui-testing"; };
CC0000000000000000000002 = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = GalleryUITests.swift; sourceTree = "<group>"; };
CC0000000000000000000003 = {isa = PBXFileReference; explicitFileType = wrapper.cfbundle; path = GalleryUITests.xctest; sourceTree = BUILT_PRODUCTS_DIR; };
CC0000000000000000000004 = {isa = XCConfigurationList; buildConfigurations = (CC0000000000000000000007,CC0000000000000000000008); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug; };
CC0000000000000000000005 = {isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = (CC0000000000000000000009); runOnlyForDeploymentPostprocessing = 0; };
CC0000000000000000000006 = {isa = PBXTargetDependency; target = 100000000000000000000005; targetProxy = CC000000000000000000000A; };
CC0000000000000000000009 = {isa = PBXBuildFile; fileRef = CC0000000000000000000002; };
CC000000000000000000000A = {isa = PBXContainerItemProxy; containerPortal = 100000000000000000000001; proxyType = 1; remoteGlobalIDString = 100000000000000000000005; remoteInfo = LuminaTransfer; };
"""
if (dst / "VaultPlayback.mp4").is_file():
    resources = "AB0000000000000000000032 = {isa = PBXResourcesBuildPhase; buildActionMask = 2147483647; files = ("
    assert s.count(resources) == 1
    s = s.replace(resources, resources + "CC000000000000000000000B, ")
    extra += """
CC000000000000000000000B = {isa = PBXBuildFile; fileRef = CC000000000000000000000C; };
CC000000000000000000000C = {isa = PBXFileReference; lastKnownFileType = file; path = VaultPlayback.mp4; sourceTree = SOURCE_ROOT; };
"""
for n,config in enumerate(['Debug','Release'],7):
 extra+=f'CC000000000000000000000{n} = {{isa = XCBuildConfiguration; name = {config}; buildSettings = {{GENERATE_INFOPLIST_FILE = YES; TEST_TARGET_NAME = LuminaTransfer; PRODUCT_BUNDLE_IDENTIFIER = "{bundle}.GalleryUITests"; PRODUCT_NAME = "$(TARGET_NAME)"; TARGETED_DEVICE_FAMILY = "1,2"; SWIFT_VERSION = 5.0; }}; }};\n'
assert s.count("targets = (CC0000000000000000000001, 1000") == 1
(pr/'project.pbxproj').write_text(s.replace('objects = {','objects = {'+extra))
d=pr/'xcshareddata/xcschemes'
d.mkdir(exist_ok=True,parents=True)
ref='<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="CC0000000000000000000001" BuildableName="GalleryUITests.xctest" BlueprintName="GalleryUITests" ReferencedContainer="container:LuminaTransfer.xcodeproj"/>'
(d/'GalleryRegression.xcscheme').write_text(f'''<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="1600" version="1.7">
<BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="NO" buildForArchiving="NO" buildForAnalyzing="YES">{ref}</BuildActionEntry></BuildActionEntries></BuildAction>
<TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES"><Testables><TestableReference skipped="NO" parallelizable="NO">{ref}</TestableReference></Testables></TestAction>
</Scheme>''')
