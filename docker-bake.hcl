target "default" {
  context = "."
  dockerfile = "dockerfile"
  annotations = ["org.opencontainers.image.description=Wx chapter opener and EPUB3 generator powered by @rdartus/patchright-kit and patchright-gpu-runtime"]
  args = {
    RUNTIME_IMAGE = "ghcr.io/rdartus/patchright-gpu-runtime:1.4"
  }
  tags = ["ghcr.io/rdartus/automate-wx:latest"]
  platforms = ["linux/amd64"]
  output = ["type=registry"]
}

target "local" {
  inherits = ["default"]
  args = {
    RUNTIME_IMAGE = "patchright-gpu-runtime:local"
  }
  tags = ["automate-wx:local"]
  output = ["type=docker"]
}
