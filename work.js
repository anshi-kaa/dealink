// DealLink: Claude writes the quote, this app makes it live. No AI inside.
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const rs = n => "₹" + Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const total = q => Math.round(q.items.reduce((t, i) => t + i.qty * i.price, 0) * 100) / 100;
const hex = () => crypto.randomUUID().replaceAll("-", "");
const page = (title, body, status = 200) => new Response(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#e9eef7;color:#14213d;margin:0;padding:20px}main{max-width:620px;margin:auto;background:#fdfdff;padding:24px;border-top:8px solid #1d3a8a}
h1{font:700 1.8rem Georgia,serif;margin:0 0 8px;color:#1d3a8a}table{width:100%;border-collapse:collapse;margin:16px 0}td,th{border-bottom:1px solid #b9c6e4;padding:8px 2px;text-align:right}td:first-child,th:first-child{text-align:left}
input,textarea{box-sizing:border-box;width:100%;padding:8px;font:inherit;margin:2px 0 10px}button,.b{background:#1d3a8a;color:#fff;border:0;padding:10px 18px;font:inherit;text-decoration:none;display:inline-block;margin:4px 4px 4px 0;cursor:pointer}
.stamp{display:inline-block;border:3px double;padding:2px 12px;transform:rotate(-4deg);font-weight:700;color:#b42344}code{word-break:break-all;background:#e9eef7}</style><main>${body}</main>`,
  { status, headers: { "content-type": "text/html;charset=utf-8", "referrer-policy": "no-referrer" } });
const go = url => new Response(null, { status: 303, headers: { location: url } });

function clean(a, old = {}) {
  const q = { ...old };
  for (const k of ["client", "title", "notes", "upi", "seller"]) if (a[k] !== undefined) q[k] = String(a[k]).slice(0, 2000);
  if (a.items !== undefined) q.items = a.items.slice(0, 50).map(i => ({ name: String(i.name).slice(0, 200), qty: Number(i.qty), price: Number(i.price) }));
  if (!q.client || !q.title || !q.seller || !q.items?.length || q.items.some(i => !i.name || !(i.qty > 0) || !(i.price >= 0)))
    throw new Error("Need seller, client, title and items (name, qty > 0, price >= 0).");
  return q;
}
const save = (db, id, q) => db.prepare("UPDATE q SET d=? WHERE id=?").bind(JSON.stringify(q), id).run();
const load = async (db, id) => { const r = await db.prepare("SELECT * FROM q WHERE id=?").bind(id).first(); return r && { ...r, q: JSON.parse(r.d) }; };
const mine = async (db, key) => (await db.prepare("SELECT * FROM q WHERE owner=? ORDER BY rowid DESC").bind(key).all()).results.map(r => ({ ...r, q: JSON.parse(r.d) }));

const str = { type: "string" };
const props = { seller: { ...str, description: "Business sending the quote" }, client: str, title: str, notes: { ...str, description: "Scope, timeline, payment terms" }, upi: { ...str, description: "Seller UPI ID, only if the user gave it" },
  items: { type: "array", items: { type: "object", properties: { name: str, qty: { type: "number" }, price: { type: "number", description: "Unit price in INR" } }, required: ["name", "qty", "price"] } } };
const tools = [
  { name: "create_quote", description: "Save a draft quotation. The user reviews and publishes it in the app. Never invent prices; ask if missing.", inputSchema: { type: "object", properties: props, required: ["seller", "client", "title", "items"] } },
  { name: "list_quotes", description: "List quotes with status, views and totals, e.g. to write follow-ups.", inputSchema: { type: "object", properties: {} } },
  { name: "update_quote", description: "Change a quote that is not yet accepted.", inputSchema: { type: "object", properties: { id: str, ...props }, required: ["id"] } }];

async function call(db, key, origin, name, a = {}) {
  const dash = `${origin}/d/${key}`;
  if (name === "list_quotes") return (await mine(db, key)).map(({ id, q }) => ({ id, client: q.client, title: q.title, total: total(q), status: q.status, views: q.views, client_link: `${origin}/q/${id}` }));
  if (name === "create_quote") {
    const id = hex(), q = { ...clean(a), status: "draft", views: 0 };
    await db.prepare("INSERT INTO q (id,owner,d) VALUES (?,?,?)").bind(id, key, JSON.stringify(q)).run();
    return { id, status: "draft", total: total(q), review_and_publish: `${dash}/${id}` };
  }
  if (name === "update_quote") {
    const r = await load(db, a.id);
    if (!r || r.owner !== key) throw new Error("Quote not found.");
    if (["accepted", "paid"].includes(r.q.status)) throw new Error("Accepted quotes are locked.");
    const q = clean(a, r.q); await save(db, r.id, q);
    return { id: r.id, total: total(q), review: `${dash}/${r.id}` };
  }
  throw new Error("Unknown tool");
}

async function mcp(req, db, key, origin) {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const m = await req.json().catch(() => null);
  if (!m?.method) return new Response(null, { status: 400 });
  if (m.id === undefined) return new Response(null, { status: 202 });
  const ok = result => Response.json({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") return ok({ protocolVersion: m.params?.protocolVersion || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "DealLink", version: "1.0" } });
  if (m.method === "ping") return ok({});
  if (m.method === "tools/list") return ok({ tools });
  if (m.method === "tools/call") {
    try { return ok({ content: [{ type: "text", text: JSON.stringify(await call(db, key, origin, m.params.name, m.params.arguments)) }] }); }
    catch (e) { return ok({ isError: true, content: [{ type: "text", text: e.message }] }); }
  }
  return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
}

const table = q => `<table><tr><th>Item<th>Qty<th>Rate<th>Amount</tr>${q.items.map(i => `<tr><td>${esc(i.name)}<td>${i.qty}<td>${rs(i.price)}<td>${rs(i.qty * i.price)}</tr>`).join("")}<tr><th colspan=3>Total<th>${rs(total(q))}</tr></table>`;
const field = (label, name, v) => `<label>${label}<input name=${name} value="${esc(v)}"></label>`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url), [, a, b, c] = url.pathname.split("/"), db = env.DB, post = req.method === "POST";
    await db.prepare("CREATE TABLE IF NOT EXISTS q (id TEXT PRIMARY KEY, owner TEXT, d TEXT)").run();
    const isKey = /^[0-9a-f]{32}$/.test(b || "");
    if (a === "mcp" && isKey) return mcp(req, db, b, url.origin);
    if (!a) return page("DealLink", `<h1>DealLink</h1><p>Paste the client chat into Claude. Get a quote your client can accept and pay from one link.<form method=post action=/start><button>Create my workspace</button></form>`);
    if (a === "start" && post) return go(`/d/${hex()}`);

    if (a === "d" && isKey && !c) {
      const rows = await mine(db, b);
      return page("Your quotes", `<h1>Your quotes</h1><p>Bookmark this page and keep it private. In Claude, add a custom connector with this URL:<p><code>${url.origin}/mcp/${b}</code>
      ${rows.map(({ id, q }) => `<p><a href="/d/${b}/${id}">${esc(q.client)}: ${esc(q.title)}</a><br>${rs(total(q))}, ${q.status}, ${q.views} views`).join("") || "<p>No quotes yet. Ask Claude to create one, then refresh."}`);
    }
    if (a === "d" && isKey) {
      const r = await load(db, c);
      if (!r || r.owner !== b) return page("Not found", "Quote not found.", 404);
      let q = r.q, locked = ["accepted", "paid"].includes(q.status);
      if (post) {
        const f = Object.fromEntries(await req.formData());
        if (f.do === "paid" && q.status === "accepted") q.status = "paid";
        else if (!locked) {
          try {
            f.items = f.items.split("\n").filter(l => l.trim()).map(l => { const p = l.split("|"); return { name: p[0].trim(), qty: p[1], price: p[2] }; });
            q = clean(f, q);
          } catch (e) { return page("Check the items", `${esc(e.message)} Go back and fix it.`, 400); }
          if (f.do === "publish") q.status = "sent";
        }
        await save(db, c, q); return go(url.pathname);
      }
      const link = `${url.origin}/q/${c}`;
      const share = q.status === "draft" ? "" : `<p>Client link: <code>${link}</code><br><a class=b href="https://wa.me/?text=${encodeURIComponent("Your quote: " + link)}">Share on WhatsApp</a>`;
      const body = locked
        ? `${table(q)}<p>Accepted by ${esc(q.by)} on ${esc(q.at)}${q.status === "accepted" ? `<form method=post><button name=do value=paid>Mark as paid</button></form>` : ""}`
        : `<form method=post>${field("Your business", "seller", q.seller)}${field("Client", "client", q.client)}${field("Title", "title", q.title)}<label>Items, one per line: name | qty | rate<textarea name=items rows=6>${esc(q.items.map(i => `${i.name.replaceAll("|", "/")} | ${i.qty} | ${i.price}`).join("\n"))}</textarea></label><label>Notes<textarea name=notes rows=4>${esc(q.notes)}</textarea></label>${field("UPI ID", "upi", q.upi)}<p>Total: ${rs(total(q))}<br><button name=do value=save>Save changes</button>${q.status === "draft" ? "<button name=do value=publish>Publish</button>" : ""}</form>`;
      return page(q.title, `<p><a href="/d/${b}">All quotes</a><h1>${esc(q.title)}</h1><span class=stamp>${q.status}</span>${body}${share}`);
    }

    if (a === "q" && b) {
      const r = await load(db, b);
      if (!r || r.q.status === "draft") return page("Not available", "This quote is not available yet.", 404);
      const q = r.q, stamp = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([q.seller, q.client, q.title, q.items, q.notes, q.upi])));
      const v = [...new Uint8Array(stamp)].map(x => x.toString(16)).join("");
      if (post && q.status === "sent") {
        const f = await req.formData(), name = String(f.get("name") || "").trim().slice(0, 100);
        if (f.get("v") !== v) return page("Quote changed", `This quote was just updated. <a href="/q/${b}">Read the new version</a>.`, 409);
        if (name) await save(db, b, { ...q, status: "accepted", by: name, at: new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) });
        return go(url.pathname);
      }
      if (!post && q.status === "sent") await save(db, b, { ...q, views: q.views + 1 });
      const pay = q.upi ? `<p><a class=b href="upi://pay?${esc(new URLSearchParams({ pa: q.upi, pn: q.seller, am: total(q), cu: "INR" }).toString())}">Pay ${rs(total(q))} by UPI</a><br>Opens on a phone. UPI ID: ${esc(q.upi)}` : "";
      const action = q.status === "sent" ? `<form method=post><input type=hidden name=v value=${v}><label>Type your name to accept<input name=name required></label><button>Accept quote</button></form>`
        : `<span class=stamp>${q.status}</span><p>Accepted by ${esc(q.by)}, ${esc(q.at)}${q.status === "accepted" ? pay : ""}`;
      return page(q.title, `<p>${esc(q.seller)} to ${esc(q.client)}<h1>${esc(q.title)}</h1>${table(q)}<p style=white-space:pre-wrap>${esc(q.notes)}</p>${action}`);
    }
    return page("Not found", "Page not found.", 404);
  }
};
