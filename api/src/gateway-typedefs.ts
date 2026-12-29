/**
 * Fields the gateway itself serves (see gateway.ts), outside any subgraph.
 * Kept out of supergraph.ts: importing that from the Worker bundled the
 * composition library and built all eight subgraph schemas at every cold
 * start (worker-bundle.test.ts guards it).
 */
export const GATEWAY_TYPEDEFS = `
  type SiteRolloutFlags { apiRead: Boolean! identityLogin: Boolean! d1Write: Boolean! }
  type MemberAuthority {
    "The org that holds the asserted host in the directory."
    orgId: ID!
    "True when identity owns this org's roles (#2101): the site reads its organizers from here, not Sanity."
    identitySource: Boolean!
    "The caller's live org role; null without a signed-in user or membership."
    role: String
  }
  extend type Query {
    health: String!
    rolloutFlags: SiteRolloutFlags
    """
    Who owns the roles of the org on the site's asserted host, also when the host is unverified, inactive or a draft (#2101). Null for a host the directory does not hold, and for every caller but the site's signed server lane.
    """
    memberAuthority: MemberAuthority
    """
    Whether identity, not Sanity, owns the org's roles (#2101): true or false. Public, for development and preview sites, whose hosts the directory does not hold. Null when the org is unknown or the gateway is not production; treat null and any error as unknown, never as false.
    """
    identityRoleSource(orgId: ID!): Boolean
  }`
