'use client'

import { useState, useEffect, useMemo } from 'react'
import { SpeakerDetailsForm } from '@/components/cfp/SpeakerDetailsForm'
import { TalkPhotosOptOutSwitch } from '@/components/photo-wall/talk/TalkPhotosOptOutSwitch'
import { AdminButton } from '@/components/admin/AdminButton'
import { Input, ErrorText } from '@/components/Form'
import { SpeakerInput, Speaker } from '@/lib/speaker/types'
import { api } from '@/lib/trpc/client'
import { useQueryClient } from '@tanstack/react-query'
import { validateSpeakerForAdmin } from '@/lib/speaker/validation'
import { useSpeakerImageUpload } from '@/hooks/useSpeakerImageUpload'
import { ModalShell } from '@/components/ModalShell'

interface SpeakerManagementModalProps {
  isOpen: boolean
  onClose: () => void
  editingSpeaker?: Speaker | null
  onSpeakerCreated?: (speaker: Speaker) => void
  onSpeakerUpdated?: (speaker: Speaker) => void
}

export function SpeakerManagementModal({
  isOpen,
  onClose,
  editingSpeaker,
  onSpeakerCreated,
  onSpeakerUpdated,
}: SpeakerManagementModalProps) {
  const queryClient = useQueryClient()

  const [speakerData, setSpeakerData] = useState<SpeakerInput>({
    name: '',
    bio: '',
    title: '',
    consent: {
      dataProcessing: { granted: false },
      publicProfile: { granted: false },
    },
  })
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [validationErrors, setValidationErrors] = useState<
    Record<string, string>
  >({})

  // Custom hook for image upload
  const {
    uploadImage,
    isUploading,
    error: uploadError,
  } = useSpeakerImageUpload({
    speakerId: editingSpeaker?._id,
  })

  // A speaker shared with another organization: only the opt-outs can be saved.
  const lockQuery = api.speaker.admin.profileLock.useQuery(
    { id: editingSpeaker?._id ?? '' },
    { enabled: isOpen && !!editingSpeaker },
  )
  const profileLocked = !!editingSpeaker && lockQuery.data?.locked === true
  // Unknown is not unlocked. A cached "locked" still allows the opt-outs.
  const lockCheckFailed =
    !!editingSpeaker && lockQuery.isError && !profileLocked

  // tRPC mutations
  const createMutation = api.speaker.admin.create.useMutation({
    onSuccess: (speaker) => {
      queryClient.invalidateQueries({ queryKey: [['speaker']] })
      onSpeakerCreated?.(speaker)
      onClose()
    },
    onError: (error) => {
      setError(error.message || 'Failed to create speaker')
    },
  })

  // Success handling lives in handleSubmit: the optional email update must
  // finish (or fail) before the list refreshes and the modal closes.
  const updateMutation = api.speaker.admin.update.useMutation({
    onError: (error) => {
      setError(error.message || 'Failed to update speaker')
      // The cached lock may be out of date.
      void lockQuery.refetch()
    },
  })

  const updateEmailMutation = api.speaker.admin.updateEmail.useMutation({
    onError: (error) => {
      setError(error.message || 'Failed to update email')
    },
  })

  const isPending =
    createMutation.isPending ||
    updateMutation.isPending ||
    updateEmailMutation.isPending ||
    isUploading
  // Saving waits until the form knows which fields it may send.
  const isCheckingLock = !!editingSpeaker && lockQuery.isLoading

  // Snapshot the pristine form (mirrors the reset effect below) so the
  // dirty-close guard only fires once the organizer has actually edited a field.
  const initialSnapshot = useMemo(() => {
    const data: SpeakerInput = editingSpeaker
      ? {
          name: editingSpeaker.name || '',
          bio: editingSpeaker.bio || '',
          title: editingSpeaker.title || '',
          image: editingSpeaker.image,
          links: editingSpeaker.links,
          consent: editingSpeaker.consent || {
            dataProcessing: { granted: false },
            publicProfile: { granted: false },
          },
        }
      : {
          name: '',
          bio: '',
          title: '',
          consent: {
            dataProcessing: { granted: false },
            publicProfile: { granted: false },
          },
        }
    return JSON.stringify({ data, email: editingSpeaker?.email || '' })
  }, [editingSpeaker])

  const isDirty =
    JSON.stringify({ data: speakerData, email }) !== initialSnapshot

  useEffect(() => {
    if (isOpen) {
      if (editingSpeaker) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- Initialize form from editing speaker
        setSpeakerData({
          name: editingSpeaker.name || '',
          bio: editingSpeaker.bio || '',
          title: editingSpeaker.title || '',
          image: editingSpeaker.image,
          links: editingSpeaker.links,
          consent: editingSpeaker.consent || {
            dataProcessing: { granted: false },
            publicProfile: { granted: false },
          },
        })
        setEmail(editingSpeaker.email || '')
      } else {
        setSpeakerData({
          name: '',
          bio: '',
          title: '',
          consent: {
            dataProcessing: { granted: false },
            publicProfile: { granted: false },
          },
        })
        setEmail('')
      }
      setError(null)
      setValidationErrors({})
    }
  }, [isOpen, editingSpeaker])

  const validateForm = () => {
    return validateSpeakerForAdmin(speakerData, email)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isCheckingLock || lockCheckFailed) return

    // Locked fields are not sent, so they are not validated.
    const errors = profileLocked ? {} : validateForm()
    if (Object.keys(errors).length > 0) {
      setValidationErrors(errors)
      return
    }

    setError(null)
    setValidationErrors({})

    if (editingSpeaker) {
      try {
        const speaker = await updateMutation.mutateAsync({
          id: editingSpeaker._id,
          data: profileLocked
            ? {
                socialTagOptOut: speakerData.socialTagOptOut,
                talkPhotosOptOut: speakerData.talkPhotosOptOut,
              }
            : speakerData,
        })
        if (!profileLocked && email && email !== editingSpeaker.email) {
          await updateEmailMutation.mutateAsync({
            id: editingSpeaker._id,
            email,
          })
        }
        await queryClient.invalidateQueries({ queryKey: [['speaker']] })
        onSpeakerUpdated?.(speaker)
        onClose()
      } catch {
        // onError already put the message in the modal; keep it open.
      }
    } else {
      createMutation.mutate({
        ...speakerData,
        email,
      })
    }
  }

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      size="3xl"
      title={editingSpeaker ? 'Edit Speaker' : 'Create New Speaker'}
      className="border border-brand-frosted-steel bg-brand-glacier-white dark:border-gray-700"
      confirmOnDirtyClose
      isDirty={isDirty && !isPending}
    >
      <form onSubmit={handleSubmit}>
        <div className="pb-6">
          {profileLocked && (
            <p className="mb-6 text-sm text-gray-600 dark:text-gray-400">
              This speaker is also connected to another organization, so only
              the speaker can edit the profile. You can still record photo and
              social tagging opt-outs.
            </p>
          )}
          <fieldset
            disabled={profileLocked}
            className="mb-6 [&:disabled_input]:opacity-60"
          >
            <Input
              name="email"
              label="Email Address"
              type="email"
              value={email}
              setValue={setEmail}
            />
            {validationErrors.email && (
              <ErrorText>{validationErrors.email}</ErrorText>
            )}
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
              This email will be used to contact the speaker and for
              authentication.
            </p>
          </fieldset>

          <SpeakerDetailsForm
            speaker={speakerData}
            // MERGE, never replace (#1148) — see `ProposalForm`. An untouched
            // organizer save omits the opt-out on purpose; replacing state
            // with that object would drop the loaded `true`, untick the box
            // and dissolve the one-way lock that depends on it.
            setSpeaker={(updated) =>
              setSpeakerData((prev) => ({ ...prev, ...updated }))
            }
            email={email}
            emails={[]}
            mode="profile"
            showEmailField={false}
            showImageUpload={true}
            showLinks={true}
            profileLocked={profileLocked}
            className=""
            onImageUpload={uploadImage}
            // An ORGANIZER editing someone else (#1148): the opt-out rides this
            // form's save instead of autosaving, is sent only if actually
            // toggled, and cannot be withdrawn here.
            socialTagActor="organizer"
            // The DISPLAYED value, kept out of `speakerData` on purpose: that
            // object is the bulk payload, and a cached row's stale `true` in it
            // would restore an opt-out the speaker may have withdrawn since.
            // Only an explicit toggle puts the key into the payload.
            storedSocialTagOptOut={editingSpeaker?.socialTagOptOut}
          />

          {/* Talk photos opt-out (talk photos spec §7.4): an organizer may set
              it, never clear it. Untouched, the key stays out of the save. */}
          {editingSpeaker && (
            <div className="mt-6 border-t border-brand-frosted-steel pt-6 dark:border-gray-600">
              <TalkPhotosOptOutSwitch
                stored={editingSpeaker.talkPhotosOptOut}
                onChange={(next) =>
                  setSpeakerData((prev) => ({
                    ...prev,
                    talkPhotosOptOut: next,
                  }))
                }
              />
            </div>
          )}

          {validationErrors.dataProcessing && (
            <ErrorText>{validationErrors.dataProcessing}</ErrorText>
          )}
          {validationErrors.publicProfile && (
            <ErrorText>{validationErrors.publicProfile}</ErrorText>
          )}
        </div>

        {(error || uploadError) && (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-4 text-red-800 dark:border-red-800 dark:bg-red-900/20 dark:text-red-200">
            {error || uploadError}
          </div>
        )}

        {lockCheckFailed && (
          <div
            role="alert"
            className="mt-4 flex flex-col items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-800 sm:flex-row sm:items-center sm:justify-between dark:border-red-800 dark:bg-red-900/20 dark:text-red-200"
          >
            <span>
              Could not check whether this profile can be edited, so saving is
              off.
            </span>
            <AdminButton
              type="button"
              variant="secondary"
              size="md"
              onClick={() => void lockQuery.refetch()}
              className="min-h-11 shrink-0"
            >
              Try again
            </AdminButton>
          </div>
        )}

        <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <AdminButton
            type="button"
            variant="secondary"
            size="md"
            onClick={onClose}
            disabled={isPending}
            className="min-h-11"
          >
            Cancel
          </AdminButton>
          <AdminButton
            type="submit"
            color="brand"
            size="md"
            disabled={isPending || isCheckingLock || lockCheckFailed}
            className="min-h-11"
          >
            {isPending
              ? editingSpeaker
                ? 'Updating...'
                : 'Creating...'
              : editingSpeaker
                ? 'Update Speaker'
                : 'Create Speaker'}
          </AdminButton>
        </div>
      </form>
    </ModalShell>
  )
}
