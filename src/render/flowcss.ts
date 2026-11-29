// Styles of the flow chart page (`/flow` on `jiradiff serve`), in a style element of their own and
// hashed in the Content-Security-Policy (see CSP in html.ts). No imports, so html.ts can read it.

export const FLOW_CSS = `
.xb.fl-b{height:56px}
.xb.fl-b.in{height:24px}
.xb .unk{fill:var(--gap);opacity:.35}
.fl-f{list-style:none;margin:0 0 8px;padding:0;border:1px solid var(--line);border-radius:var(--r);overflow:hidden;max-width:90ch}
.fl-f li{padding:10px 14px;border-top:1px solid var(--line)}
.fl-f li:first-child{border-top:0}
.fl-f li.attn{background:var(--note-bg)}
.fl-f b{font-weight:600;margin-right:4px}
.fl-f li.attn b{color:var(--attn)}
.xr.attn .xn{color:var(--attn)}
`;
