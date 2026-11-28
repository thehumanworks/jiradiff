# jiradiff as a Nix package: the TypeScript sources run by Bun. jiradiff has no runtime
# dependencies, so nothing is fetched at build time.
{
  lib,
  stdenvNoCC,
  bun,
  makeBinaryWrapper,
}:

let
  root = ../.;
  manifest = lib.importJSON ../package.json;
in
stdenvNoCC.mkDerivation {
  pname = "jiradiff";
  inherit (manifest) version;

  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions [
      ../src
      # The property tests need @hegeldev/hegel from node_modules, which the sandbox does not have.
      (lib.fileset.difference ../test ../test/property)
      ../package.json
      ../tsconfig.json
    ];
  };

  nativeBuildInputs = [ makeBinaryWrapper ];
  nativeCheckInputs = [ bun ];

  dontConfigure = true;
  dontBuild = true;

  # The unit tests need neither the network nor node_modules.
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    HOME=$TMPDIR bun test
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/jiradiff $out/bin
    cp -r src package.json tsconfig.json $out/lib/jiradiff/
    # An empty bunfig keeps a bunfig.toml in the caller's directory from changing how jiradiff runs.
    touch $out/lib/jiradiff/bunfig.toml
    makeWrapper ${lib.getExe bun} $out/bin/jiradiff \
      --add-flags "--config=$out/lib/jiradiff/bunfig.toml $out/lib/jiradiff/src/cli.ts"
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    HOME=$TMPDIR $out/bin/jiradiff --version | grep -F "${manifest.version}"
    runHook postInstallCheck
  '';

  meta = {
    inherit (manifest) description;
    homepage = "https://github.com/thehumanworks/jiradiff";
    # package.json says UNLICENSED. No license is set here: an unfree one would make Nix refuse
    # to build it without allowUnfree.
    mainProgram = "jiradiff";
    platforms = bun.meta.platforms;
  };
}
