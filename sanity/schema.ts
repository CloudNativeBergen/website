import { type SchemaTypeDefinition } from 'sanity'

import { fileAttachment, urlAttachment } from './schemaTypes/attachment'
import blockContent from './schemaTypes/blockContent'
import {
  richTextCallout,
  richTextCode,
  richTextImage,
  richTextTable,
} from './schemaTypes/richTextContent'
import conference from './schemaTypes/conference'
import conferenceBudget from './schemaTypes/conferenceBudget'
import contractTemplate from './schemaTypes/contractTemplate'
import conversation from './schemaTypes/conversation'
import conversationParticipant from './schemaTypes/conversationParticipant'
import conversationPreference from './schemaTypes/conversationPreference'
import coSpeakerInvitation from './schemaTypes/coSpeakerInvitation'
import dashboardConfig from './schemaTypes/dashboardConfig'
import domainVerification from './schemaTypes/domainVerification'
import feedbackResponse from './schemaTypes/feedbackResponse'
import contentJudgement from './schemaTypes/contentJudgement'
import message from './schemaTypes/message'
import dataProcessingConsent from './schemaTypes/dataProcessingConsent'
import emailSignInToken from './schemaTypes/emailSignInToken'
import emailSignInRateLimit from './schemaTypes/emailSignInRateLimit'
import imageGallery from './schemaTypes/imageGallery'
import galleryFolder from './schemaTypes/galleryFolder'
import notification from './schemaTypes/notification'
import organization from './schemaTypes/organization'
import organizerInvitation from './schemaTypes/organizerInvitation'
import provisioningRateLimit from './schemaTypes/provisioningRateLimit'
import provisioningRequest from './schemaTypes/provisioningRequest'
import provisioningDomainLock from './schemaTypes/provisioningDomainLock'
import review from './schemaTypes/review'
import schedule from './schemaTypes/schedule'
import scheduledReminderLog from './schemaTypes/scheduledReminderLog'
import speaker from './schemaTypes/speaker'
import speakerBadge from './schemaTypes/speakerBadge'
import speakerDinnerChoice from './schemaTypes/speakerDinnerChoice'
import sponsor from './schemaTypes/sponsor'
import sponsorActivity from './schemaTypes/sponsorActivity'
import discountCodeClaim from './schemaTypes/discountCodeClaim'
import workshopSeats from './schemaTypes/workshopSeats'
import sponsorEmailTemplate from './schemaTypes/sponsorEmailTemplate'
import sponsorForConference from './schemaTypes/sponsorForConference'
import sponsorTier from './schemaTypes/sponsorTier'
import talk from './schemaTypes/talk'
import topic from './schemaTypes/topic'
import travelSupport from './schemaTypes/travelSupport'
import travelExpense from './schemaTypes/travelExpense'
import volunteer from './schemaTypes/volunteer'
import workshopSignup from './schemaTypes/workshopSignup'
import workshopAnnouncement from './schemaTypes/workshopAnnouncement'
import socialPost from './schemaTypes/socialPost'
import socialPostVariant from './schemaTypes/socialPostVariant'
import marketingPlan from './schemaTypes/marketingPlan'
import marketingCampaign from './schemaTypes/marketingCampaign'
import marketingTask from './schemaTypes/marketingTask'
import marketingSnapshot from './schemaTypes/marketingSnapshot'
import marketingRateLimit from './schemaTypes/marketingRateLimit'
import privacyErasureLog from './schemaTypes/privacyErasureLog'
import marketingAssetCleanup from './schemaTypes/marketingAssetCleanup'
import planTemplate from './schemaTypes/planTemplate'
import marketingAsset from './schemaTypes/marketingAsset'
import videoProject from './schemaTypes/videoProject'
import planTemplateName from './schemaTypes/planTemplateName'
import staff from './schemaTypes/staff'
import invitationLetter from './schemaTypes/invitationLetter'
import photoWall from './schemaTypes/photoWall'
import wallPost from './schemaTypes/wallPost'

export const schema: { types: SchemaTypeDefinition[] } = {
  types: [
    // Tenancy (multi-tenant foundation, CaaS T1)
    organization,

    // Core content
    blockContent,
    // Homepage Rich Text vocabulary (the allowlisted escape hatch)
    richTextCode,
    richTextImage,
    richTextTable,
    richTextCallout,
    dataProcessingConsent,
    fileAttachment,
    urlAttachment,

    // Conference
    conference,
    conferenceBudget,
    organizerInvitation,
    domainVerification,
    schedule,
    scheduledReminderLog,
    dashboardConfig,
    imageGallery,
    galleryFolder,
    volunteer,
    staff,
    notification,
    conversation,
    conversationParticipant,
    message,
    conversationPreference,

    // Topics & Talks
    talk,
    feedbackResponse,
    contentJudgement,
    topic,
    review,
    workshopSignup,
    workshopAnnouncement,

    // Speakers
    speaker,
    speakerBadge,
    speakerDinnerChoice,
    coSpeakerInvitation,
    travelSupport,
    travelExpense,

    // Sponsors
    sponsor,
    sponsorActivity,
    discountCodeClaim,
    sponsorEmailTemplate,
    sponsorForConference,
    sponsorTier,
    contractTemplate,

    // Participants
    invitationLetter,

    // Social posting core (marketing slice 1, #1004)
    socialPost,
    socialPostVariant,
    // Marketing Plan (marketing slice 1, #1011)
    marketingPlan,
    marketingCampaign,
    marketingTask,
    marketingSnapshot,
    planTemplate,
    // Marketing asset gallery (#1160)
    marketingAsset,
    // Saved studio videos (#1181)
    videoProject,

    // Photo Wall (Photo Wall spec §4), read-only: organizers use /admin/photo-wall
    photoWall,
    wallPost,

    // Platform-internal identity artifacts (hidden from the Studio structure —
    // see STUDIO_HIDDEN_TYPES in sanity.config.ts). Registered only so their
    // shape is typed and documented; nobody edits them by hand.
    emailSignInToken,
    emailSignInRateLimit,

    // Platform-internal provisioning artifacts (#753) — the machine API's
    // idempotency receipts and abuse counters. Same rule: registered for shape
    // and documentation only, hidden from the Studio structure.
    provisioningRequest,
    provisioningRateLimit,
    provisioningDomainLock,

    // Platform-internal marketing abuse counters (#1018). Same rule again.
    marketingRateLimit,
    // The atomic reservation of a Plan Template's name (#1123). Same rule.
    planTemplateName,
    // A failed gallery upload's file, awaiting the delayed orphan check
    // (#1167). Same rule.
    marketingAssetCleanup,
    // The seats guard of a workshop (#1344). Same rule.
    workshopSeats,
    // Audit records of admin Privacy page erasures (#1045). Same rule.
    privacyErasureLog,
  ],
}

/**
 * Document types that must NOT appear in the Studio's structure list or search.
 * These are platform-internal auth artifacts, not content.
 */
export const STUDIO_HIDDEN_TYPES: readonly string[] = [
  'emailSignInToken',
  'emailSignInRateLimit',
  'provisioningRequest',
  'provisioningRateLimit',
  'provisioningDomainLock',
  'marketingRateLimit',
  'planTemplateName',
  'marketingAssetCleanup',
  'workshopSeats',
  'privacyErasureLog',
]
