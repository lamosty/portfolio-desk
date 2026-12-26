import { secret } from "../config";

/** Exact consumer domains by region; providers with many country domains are matched by name below. */
const CONSUMER_DOMAINS = [
  // International
  "gmail.com", "googlemail.com", "msn.com", "icloud.com", "me.com", "mac.com", "proton.me", "pm.me", "tutanota.com", "zoho.com", "mail.com",
  // Germany and Austria
  "web.de", "t-online.de", "freenet.de", "posteo.de", "mailbox.org", "aon.at", "chello.at",
  // France and Belgium
  "orange.fr", "wanadoo.fr", "free.fr", "laposte.net", "sfr.fr", "skynet.be", "telenet.be",
  // Italy and Spain
  "libero.it", "virgilio.it", "tiscali.it", "alice.it", "tin.it", "telefonica.net", "terra.es",
  // United Kingdom, Ireland and the Netherlands
  "btinternet.com", "sky.com", "virginmedia.com", "talktalk.net", "eircom.net", "ziggo.nl", "kpnmail.nl", "home.nl",
  // Nordics
  "online.no", "telia.com", "luukku.com",
  // Central and Eastern Europe
  "wp.pl", "o2.pl", "onet.pl", "interia.pl", "seznam.cz", "email.cz", "centrum.cz", "azet.sk", "centrum.sk", "zoznam.sk", "post.sk",
  "freemail.hu", "citromail.hu", "abv.bg",
];

/** Validate identification at the header boundary; errors must never disclose it. */
export function outboundIdentity(value: string, where: string): string {
  const lower = value.toLowerCase();
  const owners = (secret("OWNER_ADDRESSES") ?? "").split(",").map(address => address.trim().toLowerCase()).filter(Boolean);
  // Common consumer mail providers across Europe and worldwide; a personal address never goes into an outbound header.
  const personalDomain = new RegExp(`(?:^|\\.)(?:${CONSUMER_DOMAINS.map(d => d.replace(/\./g, "\\.")).join("|")})$|(?:^|\\.)(?:outlook|hotmail|live|yahoo|protonmail|gmx|aol|yandex)\\.[a-z0-9.-]+$`, "i");
  const domains = value.matchAll(/[^\s<>(),;:@]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi);
  if (owners.some(address => lower.includes(address)) || [...domains].some(match => personalDomain.test(match[1]!)))
    throw new Error(`Outbound identity refused at ${where}: personal contact is not allowed.`);
  return value;
}
