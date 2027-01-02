// cfp: the public face of the conference's call for papers (#2077). The
// tenant comes from the envelope only. CFP dates and the conference's enabled
// formats are on Conference (conference subgraph); talk details are in
// program. The public reads carry no proposal state other than confirmed and
// no speaker contact; only MyProposal, behind the speaker-of-this-talk check,
// carries the talk's speakers' emails (as the site's portal does). Reviews
// and scores are on the Organizer* types only, behind the organizer check in
// data/index.ts (#2079).
import { GraphQLScalarType, valueFromASTUntyped } from 'graphql'
import { builder } from './builder'
import type { ResolverContext } from './worker'
import {
  OPTIONS,
  type MyProposal,
  type MySpeaker,
  type Consent,
  type Attachment,
  type Invitation,
  type ScheduleInfo,
  type ProposalFields,
  type CfpTalk,
  type CfpTopic,
  type Option,
  type ProposalCounts,
  type SpeakerRef,
  type OrganizerProposal,
  type OrganizerProposalDetail,
  type OrganizerReview,
  type OrganizerSpeaker,
  type OrganizerSpeakerDetail,
  type ReviewStats,
  type SpeakerTalk,
} from './data'

const size = (assumedSize: number) => ({ listSize: { assumedSize } })
const str = { nullable: true } as const

// The generated builder declares no scalars; JSON is registered through a
// widened view of the same builder instance.
const JSON_ = (
  builder as unknown as PothosSchemaTypes.SchemaBuilder<
    PothosSchemaTypes.ExtendDefaultTypes<{
      Context: ResolverContext
      Scalars: { JSON: { Input: unknown; Output: unknown } }
    }>
  >
).addScalarType(
  'JSON',
  new GraphQLScalarType({
    name: 'JSON',
    description: 'Any JSON value. Fields using it document the shape.',
    serialize: (v) => v,
    parseValue: (v) => v,
    parseLiteral: (ast, vars) => valueFromASTUntyped(ast, vars),
  }),
) as never

const OptionType = builder.objectRef<Option>('CfpOption').implement({
  fields: (t) => ({
    value: t.exposeString('value'),
    label: t.exposeString('label'),
  }),
})

const TopicType = builder.objectRef<CfpTopic>('CfpTopic').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    title: t.exposeString('title', str),
    description: t.exposeString('description', str),
    color: t.exposeString('color', str),
  }),
})

const SpeakerRefType = builder
  .objectRef<SpeakerRef>('CfpSpeakerRef')
  .implement({
    description:
      'Who presents a talk: id and display name only. The speaker model may change (#2022).',
    fields: (t) => ({
      id: t.exposeID('id'),
      name: t.exposeString('name', str),
    }),
  })

const TalkType = builder.objectRef<CfpTalk>('CfpTalk').implement({
  description:
    'A confirmed talk. The id is the one program `talk(id:)` takes for details.',
  fields: (t) => ({
    id: t.exposeID('id'),
    title: t.exposeString('title', str),
    format: t.exposeString('format', str),
    level: t.exposeString('level', str),
    language: t.exposeString('language', str),
    audiences: t.exposeStringList('audiences'),
    topicIds: t.exposeIDList('topicIds'),
    speakers: t.field({
      type: [SpeakerRefType],
      directives: size(3),
      resolve: (x) => x.speakers,
    }),
  }),
})

const CfpType = builder
  .objectRef<{ topics: CfpTopic[]; talks: CfpTalk[] }>('CallForPapers')
  .implement({
    description:
      'Dates, email and enabled formats are on Conference. Public data only.',
    fields: (t) => ({
      topics: t.field({
        type: [TopicType],
        directives: size(20),
        resolve: (x) => x.topics,
      }),
      talks: t.field({
        type: [TalkType],
        directives: size(60),
        description: 'Confirmed talks, by title.',
        resolve: (x) => x.talks,
      }),
      formats: t.field({
        type: [OptionType],
        directives: size(8),
        description:
          'Every format with its label; Conference.formats says which are enabled.',
        resolve: () => OPTIONS.formats,
      }),
      levels: t.field({
        type: [OptionType],
        directives: size(3),
        resolve: () => OPTIONS.levels,
      }),
      languages: t.field({
        type: [OptionType],
        directives: size(2),
        resolve: () => OPTIONS.languages,
      }),
      audiences: t.field({
        type: [OptionType],
        directives: size(8),
        resolve: () => OPTIONS.audiences,
      }),
    }),
  })

const ConsentType = builder
  .objectRef<Consent>('MyProposalSpeakerConsent')
  .implement({
    description: 'Whether each consent the proposal editor shows is granted.',
    fields: (t) => ({
      dataProcessing: t.exposeBoolean('dataProcessing'),
      marketing: t.exposeBoolean('marketing'),
      publicProfile: t.exposeBoolean('publicProfile'),
      photography: t.exposeBoolean('photography'),
    }),
  })

const MySpeakerType = builder
  .objectRef<MySpeaker>('MyProposalSpeaker')
  .implement({
    description:
      "A speaker on one of your proposals, as the site's speaker portal shows them.",
    fields: (t) => ({
      id: t.exposeID('id'),
      name: t.exposeString('name', str),
      image: t.exposeString('image', {
        ...str,
        description:
          'Image URL (uploaded image with crop, else the login avatar).',
      }),
      slug: t.exposeString('slug', str),
      email: t.exposeString('email', {
        ...str,
        description:
          "Shown to the talk's speakers only, as on the site; null to anyone else.",
      }),
      title: t.exposeString('title', str),
      bio: t.exposeString('bio', {
        ...str,
        description:
          'Your own entry only, as the editor shows; null on a co-speaker.',
      }),
      links: t.exposeStringList('links', {
        description: 'Your own entry only; empty on a co-speaker.',
      }),
      consent: t.field({
        type: ConsentType,
        nullable: true,
        description: 'Your own entry only; null on a co-speaker.',
        resolve: (x) => x.consent,
      }),
    }),
  })

const ScheduleInfoType = builder
  .objectRef<ScheduleInfo>('MyProposalSchedule')
  .implement({
    fields: (t) => ({
      date: t.exposeString('date', str),
      trackTitle: t.exposeString('trackTitle', str),
      startTime: t.exposeString('startTime', str),
      endTime: t.exposeString('endTime', str),
    }),
  })

const AttachmentType = builder
  .objectRef<Attachment>('MyProposalAttachment')
  .implement({
    fields: (t) => ({
      key: t.exposeID('key'),
      kind: t.exposeString('kind', { description: '`file` or `url`.' }),
      attachmentType: t.exposeString('attachmentType', str),
      title: t.exposeString('title', str),
      description: t.exposeString('description', str),
      filename: t.exposeString('filename', str),
      url: t.exposeString('url', str),
      uploadedAt: t.exposeString('uploadedAt', str),
      assetRef: t.exposeString('assetRef', {
        nullable: true,
        description:
          "The stored file's Sanity asset id. Only in your own proposals; null on a url, on a file that no longer exists, and in the organizer queries.",
      }),
    }),
  })

const InvitationType = builder
  .objectRef<Invitation>('CoSpeakerInvitation')
  .implement({
    fields: (t) => ({
      id: t.exposeID('id'),
      invitedEmail: t.exposeString('invitedEmail', str),
      invitedName: t.exposeString('invitedName', str),
      status: t.exposeString('status', {
        description:
          'pending, accepted, declined, expired or canceled; a lapsed pending invite reads expired.',
      }),
      expiresAt: t.exposeString('expiresAt', str),
      createdAt: t.exposeString('createdAt', str),
      respondedAt: t.exposeString('respondedAt', str),
      declineReason: t.exposeString('declineReason', str),
      lastRemindedAt: t.exposeString('lastRemindedAt', str),
    }),
  })

// The conference subgraph owns Conference; this one only names it by id.
const ConferenceRef = builder
  .objectRef<{ id: string }>('Conference')
  .implement({ fields: (t) => ({ id: t.exposeID('id') }) })
builder.asEntity(ConferenceRef, {
  // resolvable: false; the stub resolver is never called by the router.
  key: builder.keyDirective(builder.selection<{ id: string }>('id'), false),
  resolveReference: () => null,
})

// Operator conference stats (#2142): cfp adds proposal counts to the entity
// tenant-directory's operator `conferences` list returns. Guard before fetch:
// only a PlatformContext resolves the reference, so nobody else reaches a
// count resolver.
const ProposalStatusCount = builder
  .objectRef<[string, number]>('ProposalStatusCount')
  .implement({
    fields: (t) => ({
      status: t.string({ resolve: ([s]) => s }),
      count: t.int({ resolve: ([, n]) => n }),
    }),
  })
const ProposalCountsType = builder
  .objectRef<ProposalCounts>('ProposalCounts')
  .implement({
    description:
      'Every proposal of the conference, draft and deleted included.',
    fields: (t) => ({
      total: t.exposeInt('total'),
      byStatus: t.field({
        type: [ProposalStatusCount],
        description: 'Sorted by status; a status with no proposals is absent.',
        resolve: (c) => [...c.byStatus].sort(([a], [b]) => a.localeCompare(b)),
      }),
    }),
  })
const OperatorConferenceStats = builder
  .objectRef<{ conferenceId: string }>('OperatorConferenceStats')
  .implement({
    fields: (t) => ({
      conferenceId: t.exposeID('conferenceId'),
      proposals: t.field({
        type: ProposalCountsType,
        tag: 'operator',
        resolve: async ({ conferenceId }, _, ctx) =>
          (await ctx.data.proposalCounts(conferenceId)) ?? {
            total: 0,
            byStatus: new Map(),
          },
      }),
    }),
  })
builder.asEntity(OperatorConferenceStats, {
  key: builder.selection<{ conferenceId: string }>('conferenceId'),
  resolveReference: (ref, ctx) =>
    ctx.envelope?.typ === 'platform' ? ref : null,
})

const MyProposalType = builder.objectRef<MyProposal>('MyProposal').implement({
  description:
    "One of the session user's own proposals (they are a speaker on it, #2078): their text and its status. Never reviews, scores or organizer notes.",
  fields: (t) => ({
    id: t.exposeID('id'),
    status: t.exposeString('status', {
      description:
        'draft, submitted, accepted, waitlisted, confirmed, rejected, withdrawn, canceled or deleted.',
    }),
    createdAt: t.exposeString('createdAt', str),
    updatedAt: t.exposeString('updatedAt', {
      ...str,
      description: 'myProposals is ordered by this, newest first.',
    }),
    title: t.exposeString('title', str),
    abstract: t.exposeString('abstract', {
      ...str,
      description: 'Plain text; paragraphs separated by a blank line.',
    }),
    format: t.exposeString('format', str),
    level: t.exposeString('level', str),
    language: t.exposeString('language', str),
    audiences: t.exposeStringList('audiences'),
    topicIds: t.exposeIDList('topicIds', {
      description: 'As stored: may name a topic that `topics` leaves out.',
    }),
    topics: t.field({
      type: [TopicType],
      directives: size(3),
      description:
        "In stored order, without deleted topics and another organization's. To save a proposal unchanged, send back `topicIds`.",
      resolve: (x) => x.topics,
    }),
    outline: t.exposeString('outline', str),
    prerequisites: t.exposeString('prerequisites', str),
    capacity: t.exposeInt('capacity', str),
    description: t.field({
      type: JSON_,
      nullable: true,
      description:
        'Portable Text blocks: block with style normal, h1-h3, optional bullet or number list; spans with strong, em, underline and link marks.',
      resolve: (x) => x.description as never,
    }),
    tos: t.exposeBoolean('tos', {
      description: 'Whether the Terms of Service were accepted.',
    }),
    withdrawnReason: t.exposeString('withdrawnReason', str),
    conference: t.field({
      type: ConferenceRef,
      description:
        "The request's conference. On an edition that is not published, every field but `id` is null, except to members of the organization.",
      resolve: (x) => x.conference,
    }),
    scheduleInfo: t.field({
      type: ScheduleInfoType,
      nullable: true,
      description:
        'Where an accepted or confirmed talk is on the official schedule.',
      resolve: (x) => x.scheduleInfo,
    }),
    attachments: t.field({
      type: [AttachmentType],
      directives: size(5),
      resolve: (x) => x.attachments,
    }),
    coSpeakerInvitations: t.field({
      type: [InvitationType],
      directives: size(3),
      resolve: (x) => x.coSpeakerInvitations,
    }),
    speakers: t.field({
      type: [MySpeakerType],
      directives: size(3),
      resolve: (x) => x.speakers,
    }),
  }),
})

// Organizer reads (#2079). Two proposal types, so the list cannot return a
// named review. Fields are nullable by default (Pothos), so what the data layer
// always has says `req`.
const req = { nullable: false } as const
const ReviewStatsType = builder
  .objectRef<ReviewStats>('ReviewStats')
  .implement({
    description:
      'Averages rounded to three decimals, 0 without reviews. Reviews deleted after the retention period still count.',
    fields: (t) => ({
      count: t.exposeInt('count', req),
      content: t.exposeFloat('content', req),
      relevance: t.exposeFloat('relevance', req),
      speaker: t.exposeFloat('speaker', req),
      total: t.exposeFloat('total', {
        ...req,
        description: 'Average of the three categories summed.',
      }),
    }),
  })

const SpeakerTalkType = builder
  .objectRef<SpeakerTalk>('OrganizerSpeakerTalk')
  .implement({
    description: "Another talk by one of the proposal's speakers.",
    fields: (t) => ({
      id: t.exposeID('id', req),
      title: t.exposeString('title', str),
      status: t.exposeString('status', str),
      createdAt: t.exposeString('createdAt', req),
      topics: t.field({
        type: [TopicType],
        ...req,
        directives: size(3),
        resolve: (x) => x.topics,
      }),
      conferenceId: t.exposeID('conferenceId', {
        ...str,
        description: 'Title and dates: `conferenceEditions`.',
      }),
      reviewStats: t.field({
        type: ReviewStatsType,
        nullable: true,
        description: "Null for another organization's talk.",
        resolve: (x) => x.reviewStats,
      }),
    }),
  })

type Fields<T extends object> = Parameters<
  Extract<
    Parameters<
      ReturnType<typeof builder.objectRef<T>>['implement']
    >[0]['fields'],
    (...a: never[]) => unknown
  >
>[0]

const speakerFields = (t: Fields<OrganizerSpeaker>) => ({
  id: t.exposeID('id', req),
  name: t.exposeString('name', str),
  email: t.exposeString('email', str),
  image: t.exposeString('image', str),
  flags: t.exposeStringList('flags', {
    ...req,
    description: 'Organizer flags, as stored.',
  }),
  hasPreviousAcceptedTalk: t.exposeBoolean('hasPreviousAcceptedTalk', {
    ...req,
    description: 'Accepted or confirmed at another conference.',
  }),
})
const OrganizerSpeakerType = builder
  .objectRef<OrganizerSpeaker>('OrganizerProposalSpeaker')
  .implement({ fields: speakerFields })
const OrganizerSpeakerDetailType = builder
  .objectRef<OrganizerSpeakerDetail>('OrganizerProposalSpeakerDetail')
  .implement({
    fields: (t) => ({
      ...speakerFields(t as never),
      title: t.exposeString('title', str),
      bio: t.exposeString('bio', str),
      links: t.exposeStringList('links', req),
      submittedTalks: t.field({
        type: [SpeakerTalkType],
        ...req,
        directives: size(5),
        description: "Their other proposals to the talk's conference.",
        resolve: (x) => x.submittedTalks,
      }),
      previousAcceptedTalks: t.field({
        type: [SpeakerTalkType],
        ...req,
        directives: size(5),
        description: 'Accepted or confirmed at other conferences.',
        resolve: (x) => x.previousAcceptedTalks,
      }),
    }),
  })

const ReviewerType = builder
  .objectRef<NonNullable<OrganizerReview['reviewer']>>(
    'OrganizerProposalReviewer',
  )
  .implement({
    fields: (t) => ({
      id: t.exposeID('id', req),
      name: t.exposeString('name', str),
      image: t.exposeString('image', str),
    }),
  })
const ReviewType = builder
  .objectRef<OrganizerReview>('OrganizerProposalReview')
  .implement({
    fields: (t) => ({
      id: t.exposeID('id', req),
      createdAt: t.exposeString('createdAt', req),
      updatedAt: t.exposeString('updatedAt', req),
      comment: t.exposeString('comment', str),
      content: t.exposeFloat('content', str),
      relevance: t.exposeFloat('relevance', str),
      speaker: t.exposeFloat('speaker', str),
      reviewer: t.field({
        type: ReviewerType,
        nullable: true,
        resolve: (x) => x.reviewer,
      }),
    }),
  })

const proposalFields = (t: Fields<Omit<OrganizerProposal, 'speakers'>>) => ({
  id: t.exposeID('id', req),
  title: t.exposeString('title', str),
  status: t.exposeString('status', {
    ...str,
    description: 'As stored, also a value this API does not list.',
  }),
  createdAt: t.exposeString('createdAt', req),
  format: t.exposeString('format', str),
  level: t.exposeString('level', str),
  language: t.exposeString('language', str),
  audiences: t.exposeStringList('audiences', req),
  description: t.field({
    type: JSON_,
    nullable: true,
    description: 'The Portable Text blocks as stored.',
    resolve: (x) => x.description as never,
  }),
  outline: t.exposeString('outline', str),
  prerequisites: t.exposeString('prerequisites', str),
  topics: t.field({
    type: [TopicType],
    ...req,
    directives: size(3),
    resolve: (x) => x.topics,
  }),
  coSpeakerInvitations: t.field({
    type: [InvitationType],
    ...req,
    directives: size(2),
    resolve: (x) => x.coSpeakerInvitations,
  }),
  attachments: t.field({
    type: [AttachmentType],
    ...req,
    directives: size(2),
    resolve: (x) => x.attachments,
  }),
  reviewStats: t.field({
    type: ReviewStatsType,
    ...req,
    resolve: (x) => x.reviewStats,
  }),
  reviewedByMe: t.exposeBoolean('reviewedByMe', {
    nullable: true,
    description:
      'Whether the caller has a review here. False once it is deleted after the retention period. Null for a platform operator: not known.',
  }),
})
const OrganizerProposalType = builder
  .objectRef<OrganizerProposal>('OrganizerProposal')
  .implement({
    description:
      'A proposal in the organizer list: review averages, never a review.',
    fields: (t) => ({
      ...proposalFields(t as never),
      speakers: t.field({
        type: [OrganizerSpeakerType],
        ...req,
        directives: size(2),
        resolve: (x) => x.speakers,
      }),
    }),
  })
const OrganizerProposalDetailType = builder
  .objectRef<OrganizerProposalDetail>('OrganizerProposalDetail')
  .implement({
    description: 'One proposal with its reviews, for organizers.',
    fields: (t) => ({
      ...proposalFields(t as never),
      updatedAt: t.exposeString('updatedAt', req),
      conferenceId: t.exposeID('conferenceId', req),
      withdrawnReason: t.exposeString('withdrawnReason', str),
      speakers: t.field({
        type: [OrganizerSpeakerDetailType],
        ...req,
        directives: size(3),
        resolve: (x) => x.speakers,
      }),
      reviews: t.field({
        type: [ReviewType],
        ...req,
        directives: size(20),
        description: 'Newest first.',
        resolve: (x) => x.reviews,
      }),
    }),
  })

type InputT = Parameters<
  Extract<
    Parameters<typeof builder.inputType>[1]['fields'],
    (...a: never[]) => unknown
  >
>[0]
const fields = (required: boolean) => (t: InputT) => ({
  title: t.string({ required }),
  abstract: t.string({
    description:
      'Plain text; paragraphs separated by a blank line. Or send description.',
  }),
  description: t.field({
    type: JSON_,
    description:
      'Portable Text, instead of abstract. Only the block types and marks MyProposal.description lists; at most 200 blocks.',
  }),
  format: t.string({ required }),
  level: t.string({ required }),
  language: t.string({ required }),
  audiences: t.stringList({ required }),
  topicIds: t.idList({ required }),
  outline: t.string(),
  prerequisites: t.string(),
  capacity: t.int(),
})
const UtmInput = builder.inputType('ProposalUtmInput', {
  description:
    'Marketing tags from the link the speaker arrived through. Stored once, at creation. A tag over 200 characters is dropped, never an error.',
  fields: (t) => ({
    source: t.string(),
    medium: t.string(),
    campaign: t.string(),
    content: t.string(),
  }),
})
const SubmitInput = builder.inputType('SubmitProposalInput', {
  fields: (t) => ({
    ...fields(true)(t),
    tos: t.boolean({ required: true, description: 'Must be true.' }),
    utm: t.field({ type: UtmInput }),
  }),
})
const DraftInput = builder.inputType('MyProposalDraftInput', {
  description: 'Only the title is required; submitting asks for the rest.',
  fields: (t) => ({
    ...fields(false)(t),
    title: t.string({ required: true }),
    tos: t.boolean({
      description: 'Must be true before the draft is submitted.',
    }),
    utm: t.field({ type: UtmInput }),
  }),
})
const UpdateInput = builder.inputType('UpdateMyProposalInput', {
  description:
    'The fields to change; one you leave out keeps its value. On an accepted or confirmed proposal only title and abstract (or description) can change, until the program is published. Any other field may be sent with its current value, which is ignored; another value is refused and nothing is saved.',
  fields: (t) => ({
    ...fields(false)(t),
    tos: t.boolean({
      description:
        'Saved on a draft only. A submitted, accepted or confirmed proposal keeps its acceptance: true is ignored, false is refused.',
    }),
  }),
})

builder.mutationType({
  fields: (t) => ({
    submitProposal: t.field({
      type: MyProposalType,
      description:
        "Submit a proposal to the request's conference while its CFP is open. Snapshots the speaker profile into it. Refused with the reason FORMATS_NOT_ANNOUNCED while the conference has not announced its session formats.",
      args: { input: t.arg({ type: SubmitInput, required: true }) },
      resolve: (_, { input }, ctx) =>
        ctx.data.mine().submit(input as ProposalFields),
    }),
    createMyProposalDraft: t.field({
      type: MyProposalType,
      description:
        "Save a new draft in the request's conference, also while its CFP is closed. Refused with the reason LIMIT_REACHED when you already have 3 active proposals.",
      args: { input: t.arg({ type: DraftInput, required: true }) },
      resolve: (_, { input }, ctx) =>
        ctx.data.mine().createDraft(input as ProposalFields),
    }),
    submitMyProposalDraft: t.field({
      type: MyProposalType,
      description:
        'Submit a draft, with any last edits, in one step. Snapshots the speaker profile into it. A refusal a client can act on is BAD_USER_INPUT with a reason: CFP_CLOSED, LATE_LINK_INVALID, FORMATS_NOT_ANNOUNCED, LIMIT_REACHED or PROPOSAL_CHANGED (reload the proposal; it may already be submitted).',
      args: {
        id: t.arg.id({ required: true }),
        input: t.arg({ type: UpdateInput }),
        lateSubmissionToken: t.arg.string({
          description:
            'The token of a late submission link from the organizers. Only used when the CFP is closed, and only for that.',
        }),
      },
      resolve: (_, { id, input, lateSubmissionToken }, ctx) =>
        ctx.data
          .mine()
          .submitDraft(
            String(id),
            (input ?? {}) as ProposalFields,
            lateSubmissionToken,
          ),
    }),
    updateMyProposal: t.field({
      type: MyProposalType,
      description:
        'Edit a draft or submitted proposal while the CFP is open, or an accepted or confirmed one within the limits of the input. A new format on a draft or submitted proposal is refused with the reason FORMATS_NOT_ANNOUNCED while the conference has not announced its session formats.',
      args: {
        id: t.arg.id({ required: true }),
        input: t.arg({ type: UpdateInput, required: true }),
      },
      resolve: (_, { id, input }, ctx) =>
        ctx.data.mine().update(String(id), input as ProposalFields),
    }),
    withdrawMyProposal: t.field({
      type: MyProposalType,
      description:
        'Withdraw a submitted, waitlisted, accepted or confirmed proposal, up to 14 days before the event.',
      args: {
        id: t.arg.id({ required: true }),
        reason: t.arg.string({
          required: true,
          description: 'Why, as the site requires; shown to the organizers.',
        }),
      },
      resolve: (_, { id, reason }, ctx) =>
        ctx.data.mine().withdraw(String(id), reason),
    }),
  }),
})

builder.queryType({
  fields: (t) => ({
    myProposals: t.field({
      type: [MyProposalType],
      directives: size(10),
      description:
        "The session user's proposals in the request's conference, including those they are a co-speaker on and deleted ones (as the site lists them), newest update first. For another conference, ask that conference's host.",
      resolve: (_, __, ctx) => ctx.data.mine().list(),
    }),
    myProposal: t.field({
      type: MyProposalType,
      description:
        "One of your proposals in the request's conference. NOT_FOUND for anything else, existing or not, including your proposal in another conference: ask that conference's host.",
      args: { id: t.arg.id({ required: true }) },
      resolve: (_, { id }, ctx) => ctx.data.mine().get(String(id)),
    }),
    proposals: t.field({
      type: [OrganizerProposalType],
      ...req,
      directives: size(50),
      description:
        "Every proposal of the request's conference except drafts, newest first. For the site acting for a signed-in owner or admin of the organization, and for a platform operator, whose every read is recorded; anyone else gets FORBIDDEN. More than 500 is an error, never a shorter list.",
      resolve: (_, __, ctx) => ctx.data.organizer().list(),
    }),
    proposal: t.field({
      type: OrganizerProposalDetailType,
      ...req,
      description:
        "One proposal of the request's organization, in any of its conferences, for the same callers as proposals. NOT_FOUND for anything else, existing or not.",
      args: { id: t.arg.id({ required: true }) },
      resolve: (_, { id }, ctx) => ctx.data.organizer().get(String(id)),
    }),
    cfp: t.field({
      type: CfpType,
      nullable: true,
      description:
        "The request's conference CFP. Null when the request has no conference.",
      resolve: (_, __, ctx) => ctx.data.cfp().cfp(),
    }),
  }),
})

// v2.9 is the first federation version with @listSize.
export const schema = builder.toSubGraphSchema({
  linkUrl: 'https://specs.apollo.dev/federation/v2.9',
  federationDirectives: ['@key', '@listSize', '@tag'],
})
