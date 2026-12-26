import { SaxesParser } from "saxes";
import { parseFlexTransfers, validFlexStatement } from "./flex";

type Node = { name: string; attrs: Record<string, string>; children: (Node | string)[] };
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\r", "&#13;").replaceAll("\n", "&#10;");
const render = (n: Node): string => {
  const start = `<${n.name}${Object.entries(n.attrs).map(([k, v]) => ` ${k}="${escape(v)}"`).join("")}`;
  return n.children.length ? `${start}>${n.children.map(c => typeof c === "string" ? escape(c) : render(c)).join("")}</${n.name}>` : `${start}/>`;
};
const day = (s: string) => s.replace(/^(\d{4})-?(\d{2})-?(\d{2}).*$/, "$1$2$3");
const valid = (s: string) => /^\d{8}$/.test(s) && Number.isFinite(Date.parse(s.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") + "T00:00:00Z"))
  && new Date(Date.parse(s.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") + "T00:00:00Z")).toISOString().slice(0, 10).replaceAll("-", "") === s;

/** Split parsed elements, never XML-looking comment/CDATA strings. Raw bytes are saved separately. */
export function splitFlexHistory(xml: string) {
  if (!validFlexStatement(xml)) throw new Error("Invalid history response.");
  const stack: Node[] = [], statements: Node[] = [], parser = new SaxesParser({ xmlns: false });
  parser.on("opentag", t => {
    const n: Node = { name: t.name, attrs: { ...t.attributes }, children: [] };
    stack.at(-1)?.children.push(n); stack.push(n);
    if (t.name === "FlexStatement") statements.push(n);
  });
  parser.on("closetag", () => { stack.pop(); });
  parser.on("text", t => { stack.at(-1)?.children.push(t); });
  parser.on("cdata", t => { stack.at(-1)?.children.push(t); });
  parser.write(xml).close();
  const seen = new Set<string>();
  return statements.flatMap(statement => {
    const account = statement.attrs.accountId, from = day(statement.attrs.fromDate ?? ""), to = day(statement.attrs.toDate ?? "");
    if (!account || seen.has(account) || !valid(from) || !valid(to) || from > to) throw new Error("Ambiguous history identity or dates.");
    seen.add(account);
    const inspect = (n: Node) => {
      if (n.attrs.accountId && n.attrs.accountId !== account) throw new Error("Mixed history identity.");
      for (const c of n.children) if (typeof c !== "string") inspect(c);
    }; inspect(statement);
    const info = statement.children.find((n): n is Node => typeof n !== "string" && n.name === "AccountInformation");
    const dates = { opened: info?.attrs.dateOpened || info?.attrs.accountOpened || null,
      funded: info?.attrs.dateFunded || info?.attrs.accountFunded || null, closed: info?.attrs.dateClosed || info?.attrs.accountClosed || null };
    const years = Number(to.slice(0, 4)) - Number(from.slice(0, 4)) + 1;
    if (years > 150) throw new Error("Invalid history span.");
    return Array.from({ length: years }, (_, i) => {
      const year = Number(from.slice(0, 4)) + i, start = from > `${year}0101` ? from : `${year}0101`, end = to < `${year}1231` ? to : `${year}1231`;
      const clip = (n: Node): Node | undefined => {
        // Opening/holding dates describe lot provenance, never the reporting day of a row.
        const raw = n.attrs.tradeDate || n.attrs.reportDate || n.attrs.date || n.attrs.dateTime || (n.name === "OpenPosition" ? statement.attrs.toDate : undefined);
        if (n !== statement && n.name !== "AccountInformation" && raw && valid(day(raw)) && (day(raw) < start || day(raw) > end)) return;
        return { ...n, attrs: n === statement ? { ...n.attrs, fromDate: start, toDate: end }
          : n.name === "ChangeInNAV" ? { fromDate: statement.attrs.fromDate!, toDate: statement.attrs.toDate!, ...n.attrs } : n.attrs,
          children: n.children.flatMap(c => { const copy = typeof c === "string" ? c : clip(c); return copy === undefined ? [] : [copy]; }) };
      };
      const split = `<FlexQueryResponse><FlexStatements count="1">${render(clip(statement)!)}</FlexStatements></FlexQueryResponse>`;
      return { account, year, from: start, to: end, xml: split, dates,
        transfers: parseFlexTransfers(split).map(({ counterpartAccount: _privateId, ...row }) => row) };
    });
  });
}
