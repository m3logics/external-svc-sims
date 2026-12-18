// Shared stylesheet injected into every Eta template via `it.css`.
// No external assets/CDNs: everything renders from the Worker itself.

export const CSS = `
:root {
  --bg: #f4f6f9;
  --panel: #ffffff;
  --ink: #1c2433;
  --muted: #667085;
  --line: #e3e8ef;
  --accent: #3b5bdb;
  --accent-ink: #ffffff;
  --ok-bg: #e6f6ec; --ok-ink: #16653a;
  --warn-bg: #fff5db; --warn-ink: #805600;
  --bad-bg: #fdeaea; --bad-ink: #9b1c1c;
  --info-bg: #e9efff; --info-ink: #2844a8;
  --neutral-bg: #eef1f5; --neutral-ink: #42506b;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; background: var(--bg); color: var(--ink);
  font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
}
.wrap { max-width: 1040px; margin: 0 auto; padding: 24px 18px 64px; }
.wrap.narrow { max-width: 820px; }
header.top {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  flex-wrap: wrap; margin-bottom: 18px;
}
.brand { font-weight: 700; font-size: 18px; letter-spacing: -0.01em; display: flex; align-items: center; gap: 8px; }
.brand .tag {
  font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em;
  background: var(--info-bg); color: var(--info-ink); padding: 2px 8px; border-radius: 999px;
}
nav { display: flex; gap: 14px; flex-wrap: wrap; }
nav a { color: var(--accent); text-decoration: none; font-weight: 600; font-size: 14px; }
nav a:hover { text-decoration: underline; }
a { color: var(--accent); }
h1 { font-size: 22px; margin: 0 0 8px; letter-spacing: -0.01em; }
h2 { font-size: 17px; margin: 0 0 10px; letter-spacing: -0.01em; }
h3 { font-size: 15px; margin: 14px 0 8px; }
p { margin: 8px 0; }
ul { margin: 8px 0; padding-left: 20px; }
li { margin: 4px 0; }
.muted { color: var(--muted); }
.small { font-size: 13px; }
.mono, code, pre, td.mono, .kv code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
code {
  background: var(--neutral-bg); color: #293246; padding: 1px 5px; border-radius: 4px;
  font-size: 0.88em; word-break: break-word;
}
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; margin-bottom: 16px; }
.card {
  background: var(--panel); border: 1px solid var(--line); border-radius: 12px;
  padding: 18px 20px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
}
.grid .card { margin-bottom: 0; }
.row-between { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.amount { font-size: 26px; font-weight: 700; letter-spacing: -0.02em; white-space: nowrap; }
.kv { display: grid; grid-template-columns: 150px 1fr; gap: 6px 14px; margin: 12px 0 0; }
.kv dt { color: var(--muted); font-size: 13px; }
.kv dd { margin: 0; min-width: 0; }
.wrap-any { overflow-wrap: anywhere; word-break: break-all; }
.pill {
  display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600;
  background: var(--neutral-bg); color: var(--neutral-ink); vertical-align: baseline;
}
.pill.ok { background: var(--ok-bg); color: var(--ok-ink); }
.pill.warn { background: var(--warn-bg); color: var(--warn-ink); }
.pill.bad { background: var(--bad-bg); color: var(--bad-ink); }
.pill.info { background: var(--info-bg); color: var(--info-ink); }
.banner {
  background: var(--info-bg); color: var(--info-ink); border: 1px solid #cdd9ff;
  border-radius: 10px; padding: 10px 14px; margin-bottom: 14px; font-size: 14px; font-weight: 600;
}
.btn {
  display: inline-block; border: 1px solid var(--line); background: #fff; color: var(--ink);
  padding: 8px 14px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer;
  text-decoration: none; line-height: 1.25; font-family: inherit;
}
.btn:hover { border-color: #c5cedb; background: #fafbfc; }
.btn-primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.btn-primary:hover { background: #2f4cc4; border-color: #2f4cc4; }
.btn-danger { background: #fff; border-color: #f0b4b4; color: var(--bad-ink); }
.btn-danger:hover { background: var(--bad-bg); }
.btn-ghost { background: transparent; }
.btn-sm { padding: 4px 10px; font-size: 13px; }
.actions { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.form-row { display: flex; gap: 14px; flex-wrap: wrap; align-items: flex-end; margin: 12px 0; }
label { display: flex; flex-direction: column; gap: 5px; font-size: 13px; font-weight: 600; color: #344054; }
input, select {
  font: inherit; font-size: 14px; padding: 8px 10px; border: 1px solid #cfd7e3; border-radius: 8px;
  background: #fff; color: var(--ink); min-width: 190px;
}
input:focus, select:focus { outline: 2px solid #b9c7f7; border-color: var(--accent); }
.table-wrap { overflow-x: auto; }
.table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table th {
  text-align: left; color: var(--muted); font-weight: 600; font-size: 12px;
  text-transform: uppercase; letter-spacing: 0.04em; padding: 8px 10px; border-bottom: 1px solid var(--line);
  white-space: nowrap;
}
.table td { padding: 9px 10px; border-bottom: 1px solid #eef1f6; vertical-align: top; }
.table tr:last-child td { border-bottom: 0; }
pre {
  margin: 0; white-space: pre-wrap; overflow-wrap: anywhere;
  background: #f8fafc; border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px;
  font-size: 13px;
}
pre.sms { font-size: 15px; margin: 10px 0 8px; background: #f7f9ff; border-color: #dde5fb; }
.msg .row-between { align-items: center; }
.wallet { text-align: right; font-size: 14px; }
.otp { font-size: 20px; font-weight: 700; letter-spacing: 0.12em; }
.endpoint-path { font-weight: 600; }
.banner-error { background: var(--bad-bg); color: var(--bad-ink); border-color: #f3c2c2; }
.hint { font-size: 13px; color: var(--muted); margin: 8px 0; }
.pay-form input, .pay-form select { width: 100%; min-width: 0; }
.form-row label.grow { flex: 1 1 240px; }
details > summary { cursor: pointer; font-size: 14px; color: var(--ink); font-weight: 600; }
details[open] > summary { margin-bottom: 10px; }
.test-data h3 { margin: 14px 0 6px; font-size: 14px; }
.test-data .table td { vertical-align: middle; }
.otp-box { letter-spacing: 0.2em; font-size: 20px !important; text-align: center; }
`;

/** Maps simulator statuses to pill CSS classes. */
export function statusClass(status: string): string {
  const s = status.toLowerCase();
  if (["success", "delivered", "sent", "accepted", "sent"].includes(s)) return "ok";
  if (["processing", "pending", "retrying", "queued", "scheduled"].includes(s)) return "warn";
  if (["failed", "rejected", "cancelled", "refund"].includes(s)) return "bad";
  return "info";
}
