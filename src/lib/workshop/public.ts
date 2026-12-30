import type { ProposalWithWorkshopData } from './types'

/**
 * The fields the public workshop page shows. `workshop.list` needs no sign-in,
 * so a field is public only when it is named here.
 */
export type PublicWorkshop = Pick<
  ProposalWithWorkshopData,
  | '_id'
  | 'title'
  | 'description'
  | 'format'
  | 'capacity'
  | 'signups'
  | 'available'
  | 'waitlistCount'
  | 'date'
  | 'startTime'
  | 'endTime'
  | 'room'
  | 'scheduleInfo'
> & {
  speakers: Pick<
    ProposalWithWorkshopData['speakers'][number],
    '_id' | 'name' | 'title' | 'slug' | 'image'
  >[]
  topics?: Pick<
    NonNullable<ProposalWithWorkshopData['topics']>[number],
    '_id' | 'title' | 'color'
  >[]
}

export function toPublicWorkshop(w: ProposalWithWorkshopData): PublicWorkshop {
  return {
    _id: w._id,
    title: w.title,
    description: w.description,
    format: w.format,
    capacity: w.capacity,
    signups: w.signups,
    available: w.available,
    waitlistCount: w.waitlistCount,
    date: w.date,
    startTime: w.startTime,
    endTime: w.endTime,
    room: w.room,
    scheduleInfo: w.scheduleInfo,
    // A reference to a deleted document reads as null.
    speakers: (w.speakers ?? []).filter(Boolean).map((s) => ({
      _id: s._id,
      name: s.name,
      title: s.title,
      slug: s.slug,
      image: s.image,
    })),
    topics: (w.topics ?? []).filter(Boolean).map((t) => ({
      _id: t._id,
      title: t.title,
      color: t.color,
    })),
  }
}
