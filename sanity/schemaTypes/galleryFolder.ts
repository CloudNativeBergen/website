import { defineField, defineType } from 'sanity'

/**
 * A gallery album (#2263). One level, per conference. `visibility` decides who
 * may see the album's photos: `public` (everyone), `speakers` (accepted or
 * confirmed speakers of the edition) or `tagged` (only the speaker tagged in
 * the photo). A photo with no folder counts as public.
 */
export const GALLERY_FOLDER_VISIBILITIES = [
  'public',
  'speakers',
  'tagged',
] as const

export default defineType({
  name: 'galleryFolder',
  title: 'Gallery Album',
  type: 'document',
  fields: [
    defineField({
      name: 'name',
      title: 'Name',
      type: 'string',
      validation: (Rule) => Rule.required().min(1).max(100),
    }),
    defineField({
      name: 'visibility',
      title: 'Visibility',
      type: 'string',
      options: {
        list: [
          { title: 'Public', value: 'public' },
          { title: 'Speakers', value: 'speakers' },
          { title: 'Only tagged speaker', value: 'tagged' },
        ],
        layout: 'radio',
      },
      initialValue: 'public',
      validation: (Rule) => Rule.required(),
    }),
    defineField({
      name: 'conference',
      title: 'Conference',
      type: 'reference',
      to: [{ type: 'conference' }],
      validation: (Rule) => Rule.required(),
    }),
  ],
  preview: {
    select: { title: 'name', subtitle: 'visibility' },
  },
})
