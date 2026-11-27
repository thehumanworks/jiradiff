{ pkgs }:

let
  inherit (pkgs) lib;
in
{
  # Builds a program that prints `export NAME='value'` lines for one Doppler
  # config. Load them into the current shell with: eval "$(<program>)"
  withDopplerSecrets =
    {
      project,
      config,
      name ? "doppler-${project}-${config}",
      # secret names to keep; empty keeps all of them
      secrets ? [ ],
    }:
    pkgs.writeShellApplication {
      inherit name;
      runtimeInputs = [
        pkgs.doppler
        pkgs.jq
      ];
      text = ''
        if [[ -z "''${DOPPLER_TOKEN:-}" && -z "$(doppler configure get token --plain 2>/dev/null)" ]]; then
          echo ${lib.escapeShellArg "${name}: no Doppler login; starting without ${project}/${config} secrets"} >&2
          exit 0
        fi

        doppler secrets download \
          --no-file \
          --format json \
          --project ${lib.escapeShellArg project} \
          --config ${lib.escapeShellArg config} |
          jq --raw-output \
            --argjson only ${lib.escapeShellArg (builtins.toJSON secrets)} \
            'to_entries[]
              | select($only == [] or (.key | IN($only[])))
              | "export \(.key)=\(.value | @sh)"'
      '';
    };
}
