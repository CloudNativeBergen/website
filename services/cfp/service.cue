package codegen

// The cfp subgraph (#2057, step a #2077): public CFP options and the CFP's
// public outcome (confirmed talks), read-only and tenant-scoped by the
// envelope. Proxies Sanity behind a CfpSource. No proposal in draft,
// submitted, accepted, waitlisted or rejected state, no review and no
// speaker contact leaves its public reads. Step b (#2078): a speaker reads
// and writes their own proposals; the speaker link and profile come from
// identity, CFP dates from conference (both D1-owned).
// Secrets per env: SANITY_API_TOKEN_READ and SANITY_API_TOKEN_WRITE (the
// site's token names). LATE_SUBMISSION_KEY checks late-submission links
// (#2302, docs/SECRETS.md). SITE_EFFECTS_SIGNING_KEY signs the
// call to the site after a withdrawal or an edit of a confirmed talk.
service: #PlatformService & {
	name: "cfp"
	secrets: {
		required: ["GATEWAY_PUBLIC_KEY", "SANITY_API_TOKEN_READ"]
		// Optional until speaker writes go live: without the write token, writes
		// refuse; without the late key, late links do; without the site
		// effects key, the site is not called.
		optional: ["SANITY_API_TOKEN_WRITE", "LATE_SUBMISSION_KEY", "SITE_EFFECTS_SIGNING_KEY"]
	}
	db: false
	// Preview never reads production data (epic #1772, req. 8). It has
	// no SITE_URL, so it never calls the production site either.
	vars: {
		preview: {SANITY_PROJECT_ID: "mvzwvw14", SANITY_DATASET: "development"}
		production: {SANITY_PROJECT_ID: "mvzwvw14", SANITY_DATASET: "production", SITE_URL: "https://auth.konf.app"}
	}
	serviceBindings: [
		{binding: "IDENTITY", service: "konf-identity", entrypoint: "SpeakerLink"},
		{binding: "CONFERENCE", service: "konf-conference", entrypoint: "ProgramDate"},
		// Proposal submitted/withdrawn → Slack and in-app (epic #2215).
		{binding: "NOTIFICATIONS", service: "konf-notifications", entrypoint: "Notifications"},
	]
	files: "package.json": dependencies: "@sanity/client": "^7.28.0"
}
