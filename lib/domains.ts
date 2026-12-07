import { baseDomain } from "./deploy";

export const HOSTNAME = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const cnameTarget = () => process.env.DEPLOY_CNAME_TARGET ?? `cname.${baseDomain()}`;

/** API view of a custom domain with the DNS records the customer must create. */
export function domainView(d: { id: string; hostname: string; verificationToken: string; verifiedAt: Date | null; createdAt: Date }) {
  return {
    id: d.id,
    hostname: d.hostname,
    verified: Boolean(d.verifiedAt),
    verifiedAt: d.verifiedAt,
    createdAt: d.createdAt,
    dns: [
      { type: "TXT", name: `_storlytic.${d.hostname}`, value: d.verificationToken },
      { type: "CNAME", name: d.hostname, value: cnameTarget() },
    ],
  };
}
