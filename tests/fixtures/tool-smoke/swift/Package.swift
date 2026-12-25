// swift-tools-version:5.5
import PackageDescription
let package = Package(
    name: "app",
    targets: [.executableTarget(name: "app", path: ".", sources: ["main.swift", "GateGone.swift", "GateUser.swift"])]
)
