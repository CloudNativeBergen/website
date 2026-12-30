import {
  clientReadUncached as clientRead,
  clientWrite,
} from '@/lib/sanity/client'
import {
  Volunteer,
  VolunteerInput,
  VolunteerStatus,
  VolunteerWithConference,
} from './types'
import {
  mergeConferences,
  settingsFrozen,
  type ConferenceCandidate,
} from '@/lib/conference/merge'

async function enrichVolunteersConference(
  volunteers: VolunteerWithConference[],
  onFallback?: () => void,
): Promise<VolunteerWithConference[]> {
  if (!volunteers || volunteers.length === 0) return []
  const confCache = new Map<
    string,
    NonNullable<VolunteerWithConference['conference']>
  >()
  for (const v of volunteers) {
    const conf = v.conference
    if (conf?._id && !confCache.has(conf._id)) {
      confCache.set(conf._id, conf)
    }
  }
  const candidates = Array.from(confCache.values()).map((c) => ({
    ...c,
    organization: c.organization?._ref ? { _ref: c.organization._ref } : null,
  }))
  // The volunteer Slack invite is members-only (#2038).
  const mergedConfs = await mergeConferences(candidates, {
    settings: true,
    onFallback,
  })
  const confMap = new Map(mergedConfs.map((c) => [c._id, c]))
  return volunteers.map((v) => {
    const conf = v.conference
    if (!conf?._id) return v
    const merged = confMap.get(conf._id)
    return {
      ...v,
      conference: merged ? ({ ...conf, ...merged } as typeof conf) : conf,
    }
  })
}

async function enrichVolunteerConference(
  volunteer: VolunteerWithConference,
  onFallback?: () => void,
): Promise<VolunteerWithConference> {
  const [enriched] = await enrichVolunteersConference([volunteer], onFallback)
  return enriched
}

export async function getVolunteersByConference(
  conferenceId: string,
): Promise<{ volunteers: VolunteerWithConference[]; error: Error | null }> {
  try {
    const query = `*[_type == "volunteer" && conference._ref == $conferenceId] | order(_createdAt desc) {
      _id,
      _rev,
      _createdAt,
      _updatedAt,
      name,
      email,
      phone,
      occupation,
      availability,
      preferredTasks,
      assignedTasks,
      tshirtSize,
      dietaryRestrictions,
      otherInfo,
      conference->{
        _id,
        title,
        contactEmail,
        cfpEmail,
        city,
        country,
        startDate,
        domains,
        organizer,
        socialLinks,
        organization,
        theme,
        volunteerRegistrationLink,
        volunteerSlackInviteUrl
      },
      consent,
      status,
      submittedAt,
      reviewedAt,
      reviewedBy->{
        _id,
        name
      },
      reviewNotes,
      approvalEmailSentAt,
      approvalEmailSentBy->{
        _id,
        name
      },
      confirmedAt,
      ticketReminderSentAt
    }`

    const volunteers = await clientRead.fetch<VolunteerWithConference[]>(
      query,
      {
        conferenceId,
      },
    )
    return {
      volunteers: await enrichVolunteersConference(volunteers || []),
      error: null,
    }
  } catch (error) {
    return {
      volunteers: [],
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

/**
 * One volunteer with the conference. With `checkSettings`, also whether the
 * conference's links may be old ones, so they must not be offered for editing
 * (#1997). It is beside the volunteer, never on it: the public confirm page
 * reads here too. `requestHost` is for a conference with no usable domain of
 * its own; pass it only when the volunteer belongs to the request's conference.
 */
export async function getVolunteerById(
  id: string,
  {
    checkSettings = false,
    requestHost,
  }: { checkSettings?: boolean; requestHost?: string } = {},
): Promise<{
  volunteer: VolunteerWithConference | null
  error: Error | null
  settingsUnavailable?: boolean
}> {
  try {
    // groq-global-scoped: point read by id; router callers assert
    // requireDocumentInCurrentConference(id, 'volunteer') or check the
    // returned conference, as the confirm page does.
    const query = `*[_type == "volunteer" && _id == $id][0] {
      _id,
      _rev,
      _createdAt,
      _updatedAt,
      name,
      email,
      phone,
      occupation,
      availability,
      preferredTasks,
      assignedTasks,
      tshirtSize,
      dietaryRestrictions,
      otherInfo,
      conference->{
        _id,
        title,
        contactEmail,
        cfpEmail,
        city,
        country,
        startDate,
        domains,
        organizer,
        socialLinks,
        organization,
        theme,
        volunteerRegistrationLink,
        volunteerSlackInviteUrl
      },
      consent,
      status,
      submittedAt,
      reviewedAt,
      reviewedBy->{
        _id,
        name
      },
      reviewNotes,
      approvalEmailSentAt,
      approvalEmailSentBy->{
        _id,
        name
      },
      confirmedAt,
      ticketReminderSentAt
    }`

    const volunteer = await clientRead.fetch<VolunteerWithConference | null>(
      query,
      { id },
    )
    if (!volunteer) return { volunteer: null, error: null }
    let fellBack = false
    const enriched = await enrichVolunteerConference(volunteer, () => {
      fellBack = true
    })
    return {
      volunteer: enriched,
      error: null,
      ...(checkSettings && {
        settingsUnavailable:
          fellBack &&
          (await settingsFrozen(
            volunteer.conference as ConferenceCandidate,
            requestHost,
          )),
      }),
    }
  } catch (error) {
    return {
      volunteer: null,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

export async function recordVolunteerApprovalEmailSent(
  volunteerId: string,
  sentBy: string,
): Promise<{ success: boolean; error: Error | null }> {
  try {
    await clientWrite
      .patch(volunteerId)
      .set({
        approvalEmailSentAt: new Date().toISOString(),
        approvalEmailSentBy: {
          _type: 'reference',
          _ref: sentBy,
        },
      })
      .commit()
    return { success: true, error: null }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

export async function recordVolunteerTicketReminderSent(
  volunteerId: string,
  sentAt: string,
): Promise<{ success: boolean; error: Error | null }> {
  try {
    await clientWrite
      .patch(volunteerId)
      .set({ ticketReminderSentAt: sentAt })
      .commit()
    return { success: true, error: null }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

export async function confirmVolunteerAttendance(
  volunteerId: string,
  confirmedAt: string,
  expectedRevisionId?: string,
): Promise<{ success: boolean; error: Error | null }> {
  try {
    let patch = clientWrite.patch(volunteerId)
    if (expectedRevisionId) {
      patch = patch.ifRevisionId(expectedRevisionId)
    }
    await patch
      .set({
        status: VolunteerStatus.CONFIRMED,
        confirmedAt,
      })
      .commit()
    return { success: true, error: null }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

export async function declineVolunteerAttendance(
  volunteerId: string,
  declinedAt: string,
  expectedRevisionId?: string,
  reason?: string,
  existingNotes?: string,
): Promise<{ success: boolean; error: Error | null }> {
  try {
    const declineNote = reason?.trim()
      ? `Declined by volunteer: ${reason.trim()}`
      : 'Declined by volunteer'
    const reviewNotes = existingNotes?.trim()
      ? `${existingNotes.trim()}\n\n${declineNote}`
      : declineNote

    let patch = clientWrite.patch(volunteerId)
    if (expectedRevisionId) {
      patch = patch.ifRevisionId(expectedRevisionId)
    }
    await patch
      .set({
        status: VolunteerStatus.REJECTED,
        reviewedAt: declinedAt,
        reviewNotes,
      })
      .unset(['confirmedAt'])
      .commit()
    return { success: true, error: null }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

export async function hasActiveVolunteerByEmail(
  conferenceId: string,
  email: string,
): Promise<{ exists: boolean; error: Error | null }> {
  try {
    const normalizedEmail = email.trim().toLowerCase()
    const count = await clientRead.fetch<number>(
      `count(*[_type == "volunteer" && conference._ref == $conferenceId && lower(email) == $email && status != $rejected])`,
      {
        conferenceId,
        email: normalizedEmail,
        rejected: VolunteerStatus.REJECTED,
      },
    )
    return { exists: (count ?? 0) > 0, error: null }
  } catch (error) {
    return {
      exists: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

export async function createVolunteer(
  data: VolunteerInput,
): Promise<{ volunteer: Volunteer | null; error: Error | null }> {
  try {
    const document = {
      _type: 'volunteer',
      ...data,
      status: VolunteerStatus.PENDING,
      submittedAt: new Date().toISOString(),
    }

    const volunteer = (await clientWrite.create(document)) as Volunteer
    return { volunteer, error: null }
  } catch (error) {
    return {
      volunteer: null,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

export async function updateVolunteerStatus(
  volunteerId: string,
  status: VolunteerStatus,
  reviewedBy: string,
  reviewNotes?: string,
  /** Keep the existing reviewer, e.g. when reverting confirmed to approved. */
  keepReviewer = false,
): Promise<{ success: boolean; error: Error | null }> {
  try {
    const now = new Date().toISOString()
    const review = {
      reviewedAt: now,
      reviewedBy: {
        _type: 'reference',
        _ref: reviewedBy,
      },
    }
    const updates: Record<string, unknown> = { status }
    const unset: string[] = []

    if (reviewNotes !== undefined) {
      if (reviewNotes.trim()) {
        updates.reviewNotes = reviewNotes
      } else {
        unset.push('reviewNotes')
      }
    }

    let patch = clientWrite.patch(volunteerId)
    // Confirming an approved volunteer, or reverting that, keeps the original approver.
    if (status === VolunteerStatus.CONFIRMED || keepReviewer) {
      patch = patch.setIfMissing(review)
    } else {
      Object.assign(updates, review)
    }
    if (status === VolunteerStatus.CONFIRMED) {
      updates.confirmedAt = now
    } else {
      unset.push('confirmedAt')
    }

    patch = patch.set(updates)
    if (unset.length > 0) {
      patch = patch.unset(unset)
    }

    await patch.commit()
    return { success: true, error: null }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

/**
 * Review several volunteers in one transaction: same fields as
 * updateVolunteerStatus for a pending -> approved/rejected move. Callers
 * check ownership and current status first. Each patch is pinned to the
 * revision the caller read, so a concurrent edit fails the whole transaction
 * with a 409 instead of overwriting it.
 */
export async function bulkUpdateVolunteerStatus(
  volunteers: { _id: string; _rev: string }[],
  status: VolunteerStatus,
  reviewedBy: string,
): Promise<{ success: boolean; error: Error | null }> {
  try {
    const reviewedAt = new Date().toISOString()
    const tx = clientWrite.transaction()
    for (const v of volunteers) {
      tx.patch(v._id, (p) =>
        p
          .ifRevisionId(v._rev)
          .set({
            status,
            reviewedAt,
            reviewedBy: { _type: 'reference', _ref: reviewedBy },
          })
          .unset(['confirmedAt']),
      )
    }
    await tx.commit()
    return { success: true, error: null }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

/** The organizer-editable subset of a volunteer's detail fields (SE-4). */
export interface VolunteerDetailsUpdate {
  name: string
  email: string
  phone: string
  occupation: string
  availability?: string | null
  preferredTasks?: string[] | null
  assignedTasks?: string[] | null
  tshirtSize?: string | null
  dietaryRestrictions?: string | null
  otherInfo?: string | null
  reviewNotes?: string | null
}

/**
 * Patch a volunteer's own detail fields (SE-4). Required fields are always set;
 * nullable optional fields are UNSET when explicitly `null` and left untouched
 * when absent (a `.set(null)` would be ignored by Sanity, stranding stale
 * values). Never touches status/review provenance.
 */
export async function updateVolunteerDetails(
  volunteerId: string,
  data: VolunteerDetailsUpdate,
): Promise<{ success: boolean; error: Error | null }> {
  try {
    const set: Record<string, unknown> = {
      name: data.name,
      email: data.email,
      phone: data.phone,
      occupation: data.occupation,
    }
    const unset: string[] = []

    const optional: Array<keyof VolunteerDetailsUpdate> = [
      'availability',
      'preferredTasks',
      'assignedTasks',
      'tshirtSize',
      'dietaryRestrictions',
      'otherInfo',
      'reviewNotes',
    ]
    for (const key of optional) {
      const value = data[key]
      if (value === null) unset.push(key)
      else if (value !== undefined) set[key] = value
    }

    let patch = clientWrite.patch(volunteerId).set(set)
    if (unset.length > 0) patch = patch.unset(unset)
    await patch.commit()

    return { success: true, error: null }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}

export async function deleteVolunteer(
  volunteerId: string,
): Promise<{ success: boolean; error: Error | null }> {
  try {
    await clientWrite.delete(volunteerId)
    return { success: true, error: null }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error : new Error('Unknown error'),
    }
  }
}
