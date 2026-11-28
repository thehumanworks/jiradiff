{
  description = "jiradiff: show what changed in Jira between two points in time";

  inputs.nixpkgs.url = "https://flakehub.com/f/NixOS/nixpkgs/0.1"; # unstable Nixpkgs

  outputs =
    { self, ... }@inputs:

    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      forEachSupportedSystem =
        f:
        inputs.nixpkgs.lib.genAttrs supportedSystems (
          system:
          f {
            inherit system;
            pkgs = import inputs.nixpkgs { inherit system; };
          }
        );
    in
    {
      # `nix run github:thehumanworks/jiradiff -- --help`, or `nix profile install` it.
      packages = forEachSupportedSystem (
        { pkgs, system }:
        {
          jiradiff = pkgs.callPackage ./nix/package.nix { };
          default = self.packages.${system}.jiradiff;
        }
      );

      overlays.default = final: _prev: {
        jiradiff = final.callPackage ./nix/package.nix { };
      };

      # Building the package runs the unit tests.
      checks = forEachSupportedSystem (
        { system, ... }:
        {
          jiradiff = self.packages.${system}.jiradiff;
        }
      );

      devShells = forEachSupportedSystem (
        { pkgs, system }:
        let
          atlassianSecrets = (import ./nix/doppler.nix { inherit pkgs; }).withDopplerSecrets {
            project = "tools";
            config = "atlassian";
          };
          # The property tests' engine (@hegeldev/hegel) loads its native library through koffi,
          # whose prebuilt binary needs libstdc++, which Nix's Bun does not bring along. Only Bun
          # gets it on its library path, ahead of any value the caller has.
          bunWithLibstdcxx = pkgs.writeShellScriptBin "bun" ''
            export LD_LIBRARY_PATH=${
              pkgs.lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ]
            }''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
            exec ${pkgs.lib.getExe pkgs.bun} "$@"
          '';
        in
        {
          default = pkgs.mkShellNoCC {
            packages =
              pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux bunWithLibstdcxx
              ++ (with pkgs; [
                biome
                bun
                doppler
                self.packages.${system}.jiradiff
                self.formatter.${system}
              ]);

            # Browsers for `bun run test:mobile` and `bun run shot`. They come from Nix, so the
            # npm `playwright` package in package.json must stay at playwright-driver's version.
            PLAYWRIGHT_BROWSERS_PATH = pkgs.playwright-driver.browsers;
            PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
            PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
            PLAYWRIGHT_NIX_VERSION = pkgs.playwright-driver.version;
            FONTCONFIG_FILE = import ./nix/fonts.nix { inherit pkgs; };

            shellHook = ''
              eval "$(${pkgs.lib.getExe atlassianSecrets})"
              # Versioned git hooks (.githooks): format, lint, typecheck and tests before a commit.
              # Only in a jiradiff checkout, and never over a hooksPath set by someone else.
              top=$(git rev-parse --show-toplevel 2>/dev/null) || top=
              if [ -n "$top" ] && [ -f "$top/.githooks/pre-commit" ]; then
                hooks=$(git config core.hooksPath 2>/dev/null) || hooks=
                if [ -z "$hooks" ]; then
                  git config core.hooksPath .githooks 2>/dev/null || true
                elif [ "$hooks" != .githooks ]; then
                  echo "note: core.hooksPath is $hooks, so the .githooks hooks are off" >&2
                fi
              fi
              npm_pw=$(sed -n 's/.*"playwright": *"\([^"]*\)".*/\1/p' package.json 2>/dev/null)
              if [ -n "$npm_pw" ] && [ "$npm_pw" != "$PLAYWRIGHT_NIX_VERSION" ]; then
                echo "warning: package.json has playwright $npm_pw, Nix has $PLAYWRIGHT_NIX_VERSION; run: bun add -d playwright@$PLAYWRIGHT_NIX_VERSION" >&2
              fi
            '';
          };
        }
      );

      # `nix fmt`: nixfmt for Nix files, Biome (settings in biome.jsonc) for TypeScript and JSON.
      formatter = forEachSupportedSystem (
        { pkgs, ... }:
        pkgs.nixfmt-tree.override {
          runtimeInputs = [ pkgs.biome ];
          settings.formatter.biome = {
            command = "biome";
            options = [
              "format"
              "--write"
              "--no-errors-on-unmatched"
            ];
            includes = [
              "*.ts"
              "*.js"
              "*.json"
              "*.jsonc"
            ];
          };
        }
      );
    };
}
