# Fonts for the browser screenshots (`bun run shot`, `bun run test:mobile -- --shots`), so they
# look the same on any host: Inter for the page text, DejaVu for monospace and for the box-drawing
# and arrow characters Inter lacks.
{ pkgs }:

pkgs.writeText "jiradiff-fonts.conf" ''
  <?xml version="1.0"?>
  <!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
  <fontconfig>
    <dir>${pkgs.inter}/share/fonts</dir>
    <dir>${pkgs.dejavu_fonts}/share/fonts</dir>
    <cachedir prefix="xdg">fontconfig</cachedir>
    <alias binding="same"><family>system-ui</family><prefer><family>Inter</family><family>DejaVu Sans</family></prefer></alias>
    <alias binding="same"><family>sans-serif</family><prefer><family>Inter</family><family>DejaVu Sans</family></prefer></alias>
    <alias binding="same"><family>serif</family><prefer><family>DejaVu Serif</family></prefer></alias>
    <alias binding="same"><family>monospace</family><prefer><family>DejaVu Sans Mono</family></prefer></alias>
  </fontconfig>
''
