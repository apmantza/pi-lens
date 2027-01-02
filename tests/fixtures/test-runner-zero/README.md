Captured with the real tools in the local nightly image (scripts/local-nightly/Containerfile), offline:
cargo 1.100.1, go 1.26.12, Maven 3.9.16 (surefire console, `mvn -B test`), Gradle 9.9.4 (`gradle test --no-daemon`),
rspec and minitest from the image's Ruby. gradle-zero-allowed sets `failOnNoDiscoveredTests = false`, Gradle 8's behaviour.
