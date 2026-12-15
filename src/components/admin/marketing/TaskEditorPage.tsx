'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import clsx from 'clsx'
import {
  ArrowTopRightOnSquareIcon,
  CheckCircleIcon,
  ClipboardDocumentCheckIcon,
  ExclamationTriangleIcon,
  PaintBrushIcon,
  PaperAirplaneIcon,
  SwatchIcon,
  TrashIcon,
} from '@heroicons/react/24/outline'
import { AdminButton } from '@/components/admin/AdminButton'
import { AdminPageHeader } from '@/components/admin/AdminPageHeader'
import { ConfirmationModal } from '@/components/admin/ConfirmationModal'
import { useNotification } from '@/components/admin/NotificationProvider'
import { ModalShell } from '@/components/ModalShell'
import { ConnectedVariantEditor } from '@/components/admin/social/ConnectedVariantEditor'
import { useTagWarningToast } from './tagging'
import type { TagIssue } from '@/lib/marketing/tagging/checks'
import { clientTagIssues } from '@/lib/trpc/errors'
import { ManualPostView } from '@/components/admin/social/ManualPostView'
import { PublishFailureNotice } from '@/components/admin/social/PublishFailureNotice'
import {
  manualBodyFor,
  mediaCheckFor,
  useFreshManualCheck,
} from '@/components/admin/social/useFreshManualCheck'
import { useManualGalleryMedia } from '@/components/admin/social/useManualGalleryMedia'
import { failureNotice, mayAlreadyBeLive } from '@/lib/social/state-machine'
import { manualPostPath } from '@/lib/social/paths'
import { taggedUrl } from '@/lib/marketing/link'
import { publishLinkFields } from '@/lib/social/publish-link'
import { sitePathIssue, type PagePickerOption } from '@/lib/marketing/pages'
import {
  MARKETING_CHANNEL_LABELS,
  TASK_KIND_LABELS,
  type TaskEditorData,
  type TaskEditorTask,
  type TaskView,
} from '@/lib/marketing/types'
import { SOCIAL_PLATFORM_LABELS } from '@/lib/social/types'
import {
  formatDateTimeSafe,
  instantToOsloLocalInput,
  osloLocalInputToIso,
} from '@/lib/time'
import { api } from '@/lib/trpc/client'
import {
  isWaiting,
  MILESTONE_LABELS,
  milestoneSettingsHref,
  STATUS_LABELS,
} from './timeline-model'
import { useCeilingWarningToast } from './useCeilingWarningToast'
import { TaskGalleryPicker } from './TaskGalleryPicker'
import {
  STUDIO_FORMAT_IDS,
  studioFormatLabel,
  studioFormatSchema,
  type StudioFormat,
} from '@/lib/marketing-asset'
import { LiveLinksWarning } from './LiveLinksWarning'

const inputClass =
  'block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-xs focus:border-brand-cloud-blue focus:ring-1 focus:ring-brand-cloud-blue focus:outline-none disabled:opacity-60 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100'

const CUSTOM = '__custom__'

/**
 * The full-page Task editor (spec §7, #1012). The header edits what every
 * Kind shares — assignee, date, Prerequisites — and the body is the Kind's
 * tool: the single-variant editor with the page picker and the approve
 * button for a post, a tick for a checklist or event-page update, a pointer
 * to the studio for a render. Every write goes through `marketing.task.*`
 * (or `social.*` for the variant) and the page reloads its read model after.
 */
export function TaskEditorPage({ taskId }: { taskId: string }) {
  const query = api.marketing.task.get.useQuery(
    { taskId },
    { refetchOnWindowFocus: false },
  )
  const data = query.data

  if (query.error && !data) {
    return (
      <div className="space-y-4">
        <BackToPlan />
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-800 dark:bg-red-900/30 dark:text-red-200"
        >
          <p className="font-medium">The Task cannot be shown.</p>
          <p className="mt-1">{query.error.message}</p>
        </div>
      </div>
    )
  }
  if (!data) {
    return (
      <div className="space-y-4">
        <BackToPlan />
        <div className="h-96 animate-pulse rounded-xl border border-gray-200 bg-gray-50 dark:border-gray-800 dark:bg-gray-900" />
      </div>
    )
  }
  // Keyed on the Task id, not its revision: an assignee or date change
  // must not remount the page and drop an unsaved post body.
  return (
    <LoadedTaskEditor
      key={data.task._id}
      data={data}
      refreshing={query.isFetching}
      refreshFailed={Boolean(query.error)}
    />
  )
}

function BackToPlan() {
  return (
    <Link
      href="/admin/marketing"
      className="text-sm text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200"
    >
      ← Marketing plan
    </Link>
  )
}

function LoadedTaskEditor({
  data,
  refreshing,
  refreshFailed,
}: {
  data: TaskEditorData
  /** A refetch is in flight: the revision on screen is about to change. */
  refreshing: boolean
  refreshFailed: boolean
}) {
  const { task, campaign } = data
  const router = useRouter()
  const utils = api.useUtils()
  const { showNotification } = useNotification()
  const [deleting, setDeleting] = useState(false)
  // Unsaved edits in the post form: the header's Move and the approve /
  // retry actions wait for them to be saved.
  const [postDirty, setPostDirty] = useState(false)
  // A tag lookup in flight: it is about to edit the post, so the header's
  // Move waits for it like it waits for unsaved edits.
  const [tagLookup, setTagLookup] = useState(false)
  const pendingRenderTasks = data.siblings.filter(
    (sibling) =>
      sibling.handoffPending && task.prerequisiteIds.includes(sibling._id),
  )

  const refresh = () => {
    void utils.marketing.task.get.invalidate({ taskId: task._id })
    void utils.marketing.plan.get.invalidate()
  }
  const failed = (title: string) => (err: { message: string }) =>
    showNotification({ type: 'error', title, message: err.message })

  // What the delete would remove, read when the dialog opens: the same
  // guarded read and refusals as the delete (short-links spec §2.7).
  const deletion = api.marketing.task.deletionPreview.useQuery(
    { taskId: task._id },
    {
      enabled: deleting,
      // Every open reads afresh: a send or a failed post since the last open
      // changes the count, and nothing else invalidates it.
      staleTime: 0,
      refetchOnWindowFocus: false,
      retry: false,
    },
  )
  const deletionPreview = deletion.isFetching ? undefined : deletion.data
  const del = api.marketing.task.delete.useMutation({
    onSuccess: () => {
      void utils.marketing.plan.get.invalidate()
      void utils.social.listVariants.invalidate()
      showNotification({ type: 'success', title: 'Task deleted' })
      router.push('/admin/marketing')
    },
    onError: (err) => {
      setDeleting(false)
      failed('Could not delete')(err)
    },
  })

  const kindLine = `${TASK_KIND_LABELS[task.kind]}${
    task.channel ? ` · ${MARKETING_CHANNEL_LABELS[task.channel]}` : ''
  }`

  return (
    <div className="space-y-6">
      <AdminPageHeader
        icon={<ClipboardDocumentCheckIcon />}
        title={task.title}
        description={
          <>
            <span className="font-medium text-gray-700 dark:text-gray-200">
              {campaign.title}
            </span>
            {' · '}
            {kindLine}
            {' · '}
            <StatusBadge task={task} />
          </>
        }
        backLink={{ href: '/admin/marketing', label: 'Marketing plan' }}
      />

      {task.provisional && (
        <p className="flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-100">
          <ExclamationTriangleIcon className="size-4 text-amber-500" />
          Provisional date:{' '}
          {task.milestone
            ? MILESTONE_LABELS[task.milestone]
            : 'its Milestone'}{' '}
          is not set.{' '}
          <Link
            href={milestoneSettingsHref(task.milestone)}
            className="underline underline-offset-2"
          >
            Set it
          </Link>
        </p>
      )}

      <TaskMeta
        data={data}
        postDirty={postDirty || tagLookup}
        refreshing={refreshing}
        onChanged={refresh}
        onFailed={failed}
      />

      {task.kind === 'publishing' && pendingRenderTasks.length > 0 && (
        <div
          role="alert"
          className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-100"
        >
          <p className="font-medium">
            This publishing Task can publish without its image while the handoff
            is pending.
          </p>
          <p>The render is saved. Retry the image handoff from its Task:</p>
          <ul className="list-inside list-disc">
            {pendingRenderTasks.map((renderTask) => (
              <li key={renderTask._id}>
                <Link
                  href={`/admin/marketing/tasks/${renderTask._id}`}
                  className="underline underline-offset-2"
                >
                  Retry image handoff: {renderTask.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* INSTRUCTIONS FOR THE TWO KINDS WHOSE SECTION DOES NOT SHOW THEM.
          The create form offers the Instructions field for all six Kinds and
          the router stores it for all six, but only `TickSection` and
          `OutreachSection` render it — so anything typed on a Post or a Studio
          render was persisted and then invisible, with a test asserting it was
          persisted. Rendered here rather than duplicated into both sections. */}
      {(task.kind === 'publishing' || task.kind === 'studioRender') &&
        task.instructions && (
          <Panel title="Instructions">
            <p className="text-sm whitespace-pre-wrap text-gray-800 dark:text-gray-100">
              {task.instructions}
            </p>
          </Panel>
        )}

      {task.kind === 'publishing' && task.verbatimCopy && (
        <p
          role="note"
          className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100"
        >
          This copy was saved word for word from a previous edition, so it may
          still name that edition&apos;s dates or venue. Read it through before
          approving; saving a change clears this note.
        </p>
      )}

      {task.kind === 'publishing' ? (
        <PublishingSection
          data={data}
          dirty={postDirty}
          setDirty={setPostDirty}
          onTagPendingChange={setTagLookup}
          onChanged={refresh}
          onFailed={failed}
        />
      ) : task.kind === 'checklist' || task.kind === 'eventPageUpdate' ? (
        <TickSection data={data} onChanged={refresh} onFailed={failed} />
      ) : task.kind === 'studioRender' ? (
        <StudioSection data={data} onChanged={refresh} onFailed={failed} />
      ) : (
        <OutreachSection
          data={data}
          refreshing={refreshing}
          refreshFailed={refreshFailed}
          onChanged={refresh}
          onFailed={failed}
        />
      )}

      <div className="flex justify-end">
        <AdminButton
          color="red"
          variant="secondary"
          size="md"
          onClick={() => setDeleting(true)}
        >
          <TrashIcon className="mr-1 size-4" />
          Delete task
        </AdminButton>
      </div>

      <ConfirmationModal
        isOpen={deleting}
        onClose={() => setDeleting(false)}
        onConfirm={() => del.mutate({ taskId: task._id })}
        title="Delete this task?"
        message={
          task.kind === 'publishing'
            ? 'The task, its post and its post variant are removed. A post that is going out or has gone out cannot be deleted.'
            : 'The task is removed from the plan. Tasks that listed it as a prerequisite no longer wait on it.'
        }
        confirmButtonText="Delete task"
        variant="danger"
        isLoading={del.isPending}
        // Wait for the count, but never block on it (§2.7): a failed preview
        // shows its message and the delete, which re-checks everything the
        // preview refuses on, stays available — as it was before #1145.
        confirmDisabled={deletion.isFetching}
      >
        {deletion.error ? (
          <p role="alert" className="mt-4 text-sm text-red-600">
            {deletion.error.message}
          </p>
        ) : (
          // One live region from the first render, so a screen reader hears
          // the warning replace the "checking" line.
          <div role="status" className="mt-4 text-sm empty:hidden">
            {deletionPreview ? (
              <LiveLinksWarning count={deletionPreview.liveLinks} />
            ) : (
              'Checking what the delete removes…'
            )}
          </div>
        )}
      </ConfirmationModal>
    </div>
  )
}

const BADGE_TONE: Record<TaskView['status'], string> = {
  draft: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
  scheduled: 'bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200',
  publishing:
    'bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200',
  submitted:
    'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/50 dark:text-indigo-200',
  'awaiting-manual':
    'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200',
  published:
    'bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200',
  failed: 'bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-200',
  open: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
  done: 'bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200',
  skipped: 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400',
}

function StatusBadge({ task }: { task: TaskView }) {
  return (
    <span
      data-status={task.status}
      className={clsx(
        'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
        BADGE_TONE[task.status],
      )}
    >
      {STATUS_LABELS[task.status]}
    </span>
  )
}

type Handlers = {
  onChanged: () => void
  onFailed: (title: string) => (err: { message: string }) => void
}

/** What every Kind shares: assignee, date, Prerequisites, approval. */
function TaskMeta({
  data,
  postDirty,
  refreshing,
  onChanged,
  onFailed,
}: {
  data: TaskEditorData
  postDirty: boolean
  refreshing: boolean
} & Handlers) {
  const { task, siblings, organizers } = data
  const byId = useMemo(
    () => new Map([...siblings, task].map((t) => [t._id, t])),
    [siblings, task],
  )
  const [dateInput, setDateInput] = useState(() =>
    instantToOsloLocalInput(task.date ?? undefined),
  )
  // Follow the document when its date changes underneath (a colleague's
  // move, a cron re-queue), so "Move" never silently reverts it.
  const [dateBase, setDateBase] = useState(task.date)
  if (task.date !== dateBase) {
    setDateBase(task.date)
    setDateInput(instantToOsloLocalInput(task.date ?? undefined))
  }
  const setAssignee = api.marketing.task.setAssignee.useMutation({
    onSuccess: onChanged,
    onError: onFailed('Could not change the assignee'),
  })
  const warnCeilings = useCeilingWarningToast()
  const setDate = api.marketing.task.setDate.useMutation({
    onSuccess: (result) => {
      onChanged()
      warnCeilings(result)
    },
    onError: onFailed('Could not move the task'),
  })
  const setPrerequisites = api.marketing.task.setPrerequisites.useMutation({
    onSuccess: onChanged,
    onError: onFailed('Could not change the prerequisites'),
  })
  const dateIso = osloLocalInputToIso(dateInput)
  const dateChanged = dateIso !== null && dateIso !== task.date
  const retimable =
    (task.kind !== 'publishing' ||
      ['draft', 'scheduled', 'failed'].includes(task.status)) &&
    !postDirty
  // Between a write landing and the refetch arriving, the revision on
  // screen is stale; a second write then would only conflict.
  const busy =
    refreshing ||
    setAssignee.isPending ||
    setDate.isPending ||
    setPrerequisites.isPending

  return (
    <section
      aria-label="Task details"
      className="grid gap-5 rounded-xl border border-gray-200 bg-white p-4 text-sm md:grid-cols-3 dark:border-gray-800 dark:bg-gray-900"
    >
      <div className="min-w-0">
        <label
          htmlFor="task-assignee"
          className="block text-xs font-medium text-gray-500 dark:text-gray-400"
        >
          Assignee
        </label>
        <select
          id="task-assignee"
          value={task.assigneeId ?? ''}
          disabled={busy}
          onChange={(e) =>
            e.target.value &&
            setAssignee.mutate({ taskId: task._id, assigneeId: e.target.value })
          }
          className={clsx(inputClass, 'mt-1')}
        >
          {!task.assigneeId && <option value="">Unassigned</option>}
          {task.assigneeId &&
            !organizers.some((o) => o._id === task.assigneeId) && (
              <option value={task.assigneeId}>
                {task.assigneeName ?? 'Former organizer'}
              </option>
            )}
          {organizers.map((o) => (
            <option key={o._id} value={o._id}>
              {o.name}
              {o._id === data.planOwnerId ? ' (plan owner)' : ''}
            </option>
          ))}
        </select>
      </div>

      <div className="min-w-0">
        <label
          htmlFor="task-date"
          className="block text-xs font-medium text-gray-500 dark:text-gray-400"
        >
          {task.kind === 'publishing' ? 'Scheduled for' : 'Due'}
        </label>
        <div className="mt-1 flex gap-2">
          <input
            id="task-date"
            type="datetime-local"
            value={dateInput}
            disabled={busy || !retimable}
            onChange={(e) => setDateInput(e.target.value)}
            className={clsx(inputClass, 'min-w-0 flex-1')}
          />
          <AdminButton
            color="blue"
            size="sm"
            disabled={!dateChanged || busy || !retimable}
            onClick={() =>
              dateIso && setDate.mutate({ taskId: task._id, at: dateIso })
            }
          >
            Move
          </AdminButton>
        </div>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          {postDirty
            ? 'Save the post first; moving it re-times the post.'
            : !retimable
              ? 'A post that is going out keeps its time.'
              : task.milestone
                ? `Anchored to ${MILESTONE_LABELS[task.milestone]}; moving it by hand un-anchors it.`
                : 'Moved by hand; no longer follows a Milestone.'}
        </p>
      </div>

      <div className="min-w-0">
        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
          Approval
        </p>
        <p className="mt-1 text-gray-900 dark:text-gray-100">
          {task.approvedAt ? (
            <>
              <CheckCircleIcon className="mr-1 inline size-4 text-green-600" />
              Approved by {task.approvedByName ?? 'an organizer'} ·{' '}
              {formatDateTimeSafe(task.approvedAt)}
              {task.kind === 'publishing' && task.status === 'draft'
                ? ' · pulled back to draft; approve again to queue it'
                : ''}
            </>
          ) : (
            'Not yet approved.'
          )}
        </p>
      </div>

      <fieldset className="md:col-span-3">
        <legend className="text-xs font-medium text-gray-500 dark:text-gray-400">
          Prerequisites · same campaign · shown as waiting, never enforced
        </legend>
        {siblings.length === 0 ? (
          <p className="mt-1 text-gray-500 dark:text-gray-400">
            No other task in this campaign.
          </p>
        ) : (
          <ul className="mt-1 grid gap-x-6 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
            {siblings.map((s) => {
              const checked = task.prerequisiteIds.includes(s._id)
              return (
                <li key={s._id}>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={() =>
                        setPrerequisites.mutate({
                          taskId: task._id,
                          rev: task._rev,
                          prerequisiteIds: checked
                            ? task.prerequisiteIds.filter((id) => id !== s._id)
                            : [...task.prerequisiteIds, s._id],
                        })
                      }
                      className="size-4 rounded border-gray-300 text-brand-cloud-blue focus:ring-brand-cloud-blue"
                    />
                    <span className="min-w-0 truncate text-gray-900 dark:text-gray-100">
                      {s.title}
                    </span>
                    <span className="shrink-0 text-xs text-gray-500">
                      {s.complete ? '✓' : STATUS_LABELS[s.status]}
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
        {isWaiting(task, byId) && (
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Waiting on an open prerequisite. The task can still be approved.
          </p>
        )}
      </fieldset>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Publishing: page picker, derived link, the variant editor, approve
// ---------------------------------------------------------------------------

function PublishingSection({
  data,
  dirty,
  setDirty,
  onTagPendingChange,
  onChanged,
  onFailed,
}: {
  data: TaskEditorData
  dirty: boolean
  setDirty: (dirty: boolean) => void
  onTagPendingChange?: (pending: boolean) => void
} & Handlers) {
  const {
    task,
    campaign,
    variant,
    pages,
    baseUrl,
    tagByHand,
    tagPeople,
    tagMentions,
  } = data
  // Tag issues from a refused save OR a refused approval (tagging spec
  // §4.4): both land beside the tag buttons, each with its one-click fix.
  const [tagIssues, setTagIssues] = useState<TagIssue[]>([])
  const [tagPending, setTagPending] = useState(false)
  const refusedForTags = (fallback: string) => (err: { message: string }) => {
    const issues = clientTagIssues(err)
    if (issues.length > 0) setTagIssues(issues)
    else onFailed(fallback)(err)
  }
  const [targetPage, setTargetPage] = useState(task.targetPage ?? '')
  // A path the picker does not list is a custom one; the choice sticks
  // even while the typed path happens to equal a listed page.
  const [custom, setCustom] = useState(
    () => !pages.some((p) => p.path === (task.targetPage ?? '')),
  )
  // A clean picker follows the document: a colleague's page change arrives
  // with the refetch and replaces the local pick, so the next save cannot
  // write the old page back. Unsaved picks are kept.
  // The Task revision the page pick was made against. A refetch in between
  // (an assignee change, a colleague's save) must not refresh it, or the
  // save would pass compare-and-set over a page a colleague changed.
  const [pickRev, setPickRev] = useState<string | null>(null)
  // Set once a colleague's page change arrives while we hold a pick: the
  // pin then stays on the old revision so the save conflicts, and is only
  // released with the pick itself.
  const [pageConflict, setPageConflict] = useState(false)
  if (!dirty && pickRev !== null) setPickRev(null)
  if (!dirty && pageConflict) setPageConflict(false)
  const [pageBase, setPageBase] = useState(task.targetPage)
  if (task.targetPage !== pageBase) {
    // The page changed underneath. With no pick of our own, follow it; with
    // one, remember the conflict rather than writing over it.
    setPageBase(task.targetPage)
    if (pickRev === null) {
      setTargetPage(task.targetPage ?? '')
      setCustom(!pages.some((p) => p.path === (task.targetPage ?? '')))
    } else {
      setPageConflict(true)
    }
  } else if (pickRev !== null && !pageConflict && pickRev !== task._rev) {
    // A refetch that left the page alone (an assignee change, a Move): the
    // pin moves up with it, so our own header writes never wedge the save.
    setPickRev(task._rev)
  }
  const [manualError, setManualError] = useState<string | null>(null)

  const derived = useMemo(() => {
    const issue = sitePathIssue(targetPage)
    if (issue || !task.channel) return { link: null, issue }
    try {
      return {
        link: taggedUrl({
          baseUrl,
          targetPage,
          channel: task.channel,
          campaignKey: campaign.key,
          taskKey: task.key,
        }),
        issue: null,
      }
    } catch (error) {
      return {
        link: null,
        issue: error instanceof Error ? error.message : 'Not a site path',
      }
    }
  }, [targetPage, task.channel, task.key, campaign.key, baseUrl])

  // Once the post is on its way (a cron claim, a colleague's approval), the
  // form is gone and so is anything unsaved: release the header controls.
  const editable =
    variant !== null &&
    ['draft', 'scheduled', 'failed'].includes(variant.variant.status)
  useEffect(() => {
    if (!editable) setDirty(false)
  }, [editable, setDirty])

  const warnCeilings = useCeilingWarningToast()
  const warnTags = useTagWarningToast()
  const approve = api.marketing.task.approve.useMutation({
    onSuccess: (result) => {
      onChanged()
      warnCeilings(result)
      warnTags(result)
      setTagIssues([])
    },
    onError: refusedForTags('Could not approve'),
  })
  const unschedule = api.social.unscheduleVariant.useMutation({
    onSuccess: onChanged,
    onError: onFailed('Could not pull the post back'),
  })
  const retry = api.social.scheduleVariant.useMutation({
    onSuccess: (result) => {
      onChanged()
      warnCeilings(result)
      warnTags(result)
      setTagIssues([])
    },
    onError: refusedForTags('Could not retry'),
  })
  const markPosted = api.social.markPosted.useMutation({
    onSuccess: onChanged,
    onError: (err) => setManualError(err.message),
  })

  // A Bluesky post to be posted by hand runs its tag check for THIS opening
  // of the page (tagging spec §4.4, review T4 and round 3) — never from the
  // Task read's cache, nor from a check an earlier visit left in flight.
  // Every platform's photos get the private-album check (#2273); only
  // Bluesky's text gets the tag check.
  const byHand = variant?.variant.status === 'awaiting-manual'
  const bluesky = variant?.variant.platform === 'bluesky'
  const check = useFreshManualCheck(byHand ? variant.variant._id : null)
  // The gallery's GIFs and videos, offered to post by hand (assets spec §5).
  const galleryMedia = useManualGalleryMedia(
    variant?.variant.status === 'awaiting-manual'
      ? variant.variant.postId
      : null,
  )
  // FAIL CLOSED (final round, T2): the text is offered only when the fresh
  // answer is still this manual post with a checked body. When the post has
  // moved on since the Task was read (a colleague marked it posted), nothing
  // is offered and the Task is read again.
  const fresh = byHand ? manualBodyFor(check, 'awaiting-manual') : null
  const manualBody = fresh && bluesky ? fresh.manualBody : null
  const mediaCheck = byHand ? mediaCheckFor(check) : null
  const moved = fresh?.moved === true
  useEffect(() => {
    if (moved) onChanged()
    // Once per detected move; `onChanged` re-reads the Task.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moved])

  if (!variant) {
    return (
      <Panel title="Post">
        <p className="text-sm text-red-700 dark:text-red-300">
          This task has no post variant. It cannot be edited or approved.
        </p>
      </Panel>
    )
  }
  const v = variant.variant
  const platform = SOCIAL_PLATFORM_LABELS[v.platform]
  const failure = failureNotice(v)
  // The copy-ready view reloads the SAVED variant: leaving for it with
  // unsaved edits would drop them and offer stale copy as ready to post.
  const toManualView = (label: string) =>
    dirty ? (
      <span>{label} (save your changes first)</span>
    ) : (
      <Link
        href={manualPostPath(v._id)}
        className="font-medium underline underline-offset-2"
      >
        {label}
      </Link>
    )

  if (v.status === 'awaiting-manual') {
    return (
      <Panel title={`Post by hand on ${platform}`}>
        <ManualPostView
          variant={v}
          postedLink={variant.postedLink}
          postAttachments={variant.post.attachments}
          conferenceDomains={variant.conferenceDomains}
          platformZone={variant.platformZone ?? null}
          tagByHand={tagByHand}
          manualBody={manualBody}
          mediaCheck={mediaCheck}
          onRetryCheck={() => void check.refetch()}
          galleryMedia={galleryMedia}
          saving={markPosted.isPending}
          error={manualError}
          onMarkPosted={(url) => {
            setManualError(null)
            markPosted.mutate({ variantId: v._id, url })
          }}
        />
      </Panel>
    )
  }

  if (
    v.status === 'published' ||
    v.status === 'publishing' ||
    v.status === 'submitted'
  ) {
    return (
      <Panel title="Post">
        <p className="text-sm text-gray-700 dark:text-gray-200">
          {v.status === 'publishing'
            ? 'Being published right now.'
            : v.status === 'submitted'
              ? 'Sent to Buffer; confirming it went out. It usually settles within a minute.'
              : 'Published.'}{' '}
          {v.publishResult?.url && (
            <a
              href={v.publishResult.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-brand-cloud-blue underline underline-offset-2"
            >
              Open on {platform}
              <ArrowTopRightOnSquareIcon className="size-3.5" />
            </a>
          )}
        </p>
        <pre className="mt-3 rounded-md bg-gray-50 p-3 text-sm whitespace-pre-wrap text-gray-800 dark:bg-gray-800 dark:text-gray-100">
          {v.body}
        </pre>
      </Panel>
    )
  }

  const pageKey = custom
    ? CUSTOM
    : (pages.find((p) => p.path === targetPage)?.key ?? CUSTOM)

  return (
    <Panel
      title={`${platform} post`}
      aside={
        <ApproveControls
          status={v.status}
          dirty={dirty || tagPending}
          busy={
            approve.isPending ||
            unschedule.isPending ||
            retry.isPending ||
            tagPending
          }
          scheduledAt={v.scheduledAt}
          onApprove={() => approve.mutate({ taskId: task._id })}
          onUnschedule={() => unschedule.mutate({ variantId: v._id })}
          onRetry={() =>
            retry.mutate({
              variantId: v._id,
              // A hand-moved time is kept; otherwise the post default applies.
              ...(v.usesCustomTime && v.scheduledAt
                ? { scheduledAt: v.scheduledAt }
                : {}),
            })
          }
        />
      }
    >
      {/*
        RETRY IS ONE CLICK, and after an `ambiguous` or `stale-claim` failure
        the post may already be live (#1128). Retrying then publishes a SECOND
        post — `CreatePostInput` has no idempotency key. The full check-first
        flow lives on the Social posts page, which is where the failure
        notification links; this is the warning that stops the retry here from
        being taken innocently. The affordance itself is #1130.
      */}
      {mayAlreadyBeLive(v) && (
        <p
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-900/20 dark:text-amber-200"
        >
          <strong className="font-semibold">
            This post may already be live.
          </strong>{' '}
          We could not confirm whether it went out. Check {platform} before
          retrying — retrying publishes a second post. If it is already there,{' '}
          {toManualView('record it instead')}.
        </p>
      )}
      {/*
        A failure that is not "may already be live" (#1130): say why — after a
        Buffer accept, in Buffer's words — and offer the manual fallback beside
        Retry (`failureNotice` decides the wording). The
        copy-ready view on the Social posts page is where it is posted by hand
        and recorded (`failed → published`, spec §5).
      */}
      {failure && (
        <div className="mb-5">
          <PublishFailureNotice
            notice={failure}
            platform={platform}
            retry="retry"
            manual={<>{toManualView('post it by hand')} and record it</>}
          />
        </div>
      )}

      <PagePicker
        pages={pages}
        pageKey={pageKey}
        targetPage={targetPage}
        issue={
          pageConflict
            ? `Someone changed the target page to ${task.targetPage ?? 'none'} while you were editing. Reload to see it; saving now will be refused.`
            : derived.issue
        }
        link={derived.link}
        shortCode={variant?.variant.shortCode}
        shortLinkOrigin={data.shortLinkOrigin}
        onChange={(next, isCustom) => {
          if (pickRev === null) setPickRev(task._rev)
          setCustom(isCustom)
          setTargetPage(next)
          setDirty(true)
        }}
      />
      <div className="mt-5">
        <ConnectedVariantEditor
          data={variant}
          onDirtyChange={setDirty}
          onSaved={onChanged}
          task={{
            taskId: task._id,
            rev: pickRev ?? task._rev,
            targetPage: derived.link ? targetPage : null,
            taggedLink: derived.link,
            postedLink: shortLinkOf(
              { link: derived.link, shortCode: variant?.variant.shortCode },
              data.shortLinkOrigin,
            ),
          }}
          tagging={
            task.channel === 'bluesky'
              ? {
                  taskId: task._id,
                  people: tagPeople,
                  mentions: tagMentions,
                  issues: tagIssues,
                  onIssuesChange: setTagIssues,
                  onPendingChange: (pending) => {
                    setTagPending(pending)
                    onTagPendingChange?.(pending)
                  },
                  busy:
                    approve.isPending ||
                    retry.isPending ||
                    unschedule.isPending,
                }
              : undefined
          }
        />
      </div>
    </Panel>
  )
}

function ApproveControls({
  status,
  dirty,
  busy,
  scheduledAt,
  onApprove,
  onUnschedule,
  onRetry,
}: {
  status: TaskView['status']
  dirty: boolean
  busy: boolean
  scheduledAt: string | null
  onApprove: () => void
  onUnschedule: () => void
  onRetry: () => void
}) {
  if (status === 'draft') {
    return (
      <div className="text-right">
        <AdminButton
          color="green"
          size="md"
          disabled={busy || dirty}
          onClick={onApprove}
        >
          <CheckCircleIcon className="mr-1 size-4" />
          Approve
        </AdminButton>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          {dirty
            ? 'Save your changes first.'
            : scheduledAt
              ? `Queues it for ${formatDateTimeSafe(scheduledAt)}.`
              : 'Set a time first.'}
        </p>
      </div>
    )
  }
  if (status === 'scheduled') {
    return (
      <div className="text-right">
        <AdminButton
          color="blue"
          variant="secondary"
          size="md"
          disabled={busy}
          onClick={onUnschedule}
        >
          Pull back to draft
        </AdminButton>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Approved
          {scheduledAt ? ` · goes out ${formatDateTimeSafe(scheduledAt)}` : ''}
        </p>
      </div>
    )
  }
  if (status === 'failed') {
    return (
      <div className="text-right">
        <AdminButton
          color="orange"
          size="md"
          disabled={busy || dirty}
          onClick={onRetry}
        >
          Retry
        </AdminButton>
        <p className="mt-1 text-xs text-red-700 dark:text-red-300">
          {dirty ? 'Save your changes first.' : 'The last publish failed.'}
        </p>
      </div>
    )
  }
  return null
}

/**
 * The short link a Task's link sits behind, or `null` when there is none — no
 * code yet, or no short-link origin — so a long fallback is never labelled a
 * short link. Decided by `linkDestination`, set only when shortening happened.
 */
function shortLinkOf(
  variant: { link: string | null; shortCode?: string | null },
  shortLinkOrigin: string | null,
): string | null {
  const fields = publishLinkFields(variant, shortLinkOrigin)
  return fields.linkDestination ? (fields.link ?? null) : null
}

function PagePicker({
  pages,
  pageKey,
  targetPage,
  issue,
  link,
  shortCode,
  shortLinkOrigin,
  onChange,
  description = 'Written into the post when you save; the campaign and task tags are what the report attributes visits to.',
}: {
  description?: string
  pages: PagePickerOption[]
  pageKey: string
  targetPage: string
  issue: string | null
  /** The tagged link: what a short link expands to. */
  link: string | null
  shortCode: string | null | undefined
  shortLinkOrigin: string | null
  onChange: (path: string, custom: boolean) => void
}) {
  // What a reader sees is the short link (short-links spec §2.7), through
  // the mapping the publisher uses; the tagged link is where it goes.
  const shown = publishLinkFields({ link, shortCode }, shortLinkOrigin)
  const destination = shown.linkDestination ?? null
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div>
        <label
          htmlFor="task-page"
          className="block text-sm font-medium text-gray-700 dark:text-gray-200"
        >
          Target page
        </label>
        <select
          id="task-page"
          value={pageKey}
          onChange={(e) => {
            const picked = pages.find((p) => p.key === e.target.value)
            if (picked) onChange(picked.path, false)
            else onChange('', true)
          }}
          className={clsx(inputClass, 'mt-1')}
        >
          {pages.map((p) => (
            <option key={p.key} value={p.key}>
              {p.label} · {p.path}
            </option>
          ))}
          <option value={CUSTOM}>Custom path…</option>
        </select>
        {pageKey === CUSTOM && (
          <input
            aria-label="Custom path"
            type="text"
            value={targetPage}
            placeholder="/some/page"
            onChange={(e) => onChange(e.target.value, true)}
            aria-invalid={issue !== null}
            className={clsx(inputClass, 'mt-2')}
          />
        )}
        {issue && (
          <p
            role="alert"
            className="mt-1 text-xs text-red-600 dark:text-red-400"
          >
            {issue}
          </p>
        )}
      </div>
      <div>
        <p className="block text-sm font-medium text-gray-700 dark:text-gray-200">
          {destination ? 'Short link' : 'Tagged link'}
        </p>
        <p
          data-testid="tagged-link"
          className="mt-1 rounded-md border border-dashed border-gray-300 bg-gray-50 px-3 py-2 font-mono text-xs break-all text-gray-700 dark:border-gray-600 dark:bg-gray-800/60 dark:text-gray-200"
        >
          {shown.link ?? '—'}
        </p>
        {destination && (
          <p className="mt-1 text-xs break-all text-gray-600 dark:text-gray-300">
            <span className="font-medium">Goes to </span>
            <span data-testid="link-destination" className="font-mono">
              {destination}
            </span>
          </p>
        )}
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          {description}
        </p>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Checklist / event-page update: instructions, tick done, skip with reason
// ---------------------------------------------------------------------------

function TickSection({
  data,
  onChanged,
  onFailed,
}: { data: TaskEditorData } & Handlers) {
  const { task } = data
  const [externalUrl, setExternalUrl] = useState(task.externalUrl ?? '')
  const complete = api.marketing.task.complete.useMutation({
    onSuccess: onChanged,
    onError: onFailed('Could not mark done'),
  })
  const busy = complete.isPending
  const isEvent = task.kind === 'eventPageUpdate'

  return (
    <Panel
      title={TASK_KIND_LABELS[task.kind]}
      aside={
        task.status === 'open' ? (
          <div className="flex gap-2">
            <AdminButton
              color="green"
              size="md"
              disabled={busy}
              onClick={() =>
                complete.mutate({
                  taskId: task._id,
                  // An emptied field clears a URL stored earlier.
                  ...(isEvent
                    ? { externalUrl: externalUrl.trim() || null }
                    : {}),
                })
              }
            >
              <CheckCircleIcon className="mr-1 size-4" />
              Mark done
            </AdminButton>
            <SkipControl
              task={task}
              disabled={busy}
              onChanged={onChanged}
              onFailed={onFailed}
            />
          </div>
        ) : null
      }
    >
      {task.instructions ? (
        <p className="text-sm whitespace-pre-wrap text-gray-800 dark:text-gray-100">
          {task.instructions}
        </p>
      ) : (
        <p className="text-sm text-gray-500 dark:text-gray-400">
          No instructions on this task.
        </p>
      )}
      {isEvent && (
        <div className="mt-4 max-w-xl">
          <label
            htmlFor="task-external-url"
            className="block text-sm font-medium text-gray-700 dark:text-gray-200"
          >
            Page or listing URL (optional)
          </label>
          <input
            id="task-external-url"
            type="url"
            value={externalUrl}
            disabled={task.status !== 'open'}
            onChange={(e) => setExternalUrl(e.target.value)}
            placeholder="https://…"
            className={clsx(inputClass, 'mt-1')}
          />
          {task.status !== 'open' && task.externalUrl && (
            <a
              href={task.externalUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-flex items-center gap-1 text-xs text-brand-cloud-blue underline underline-offset-2"
            >
              Open
              <ArrowTopRightOnSquareIcon className="size-3" />
            </a>
          )}
        </div>
      )}
      {task.status === 'done' && (
        <p className="mt-4 flex items-center gap-1.5 text-sm text-green-700 dark:text-green-300">
          <CheckCircleIcon className="size-4" />
          Done.
        </p>
      )}
      <SkippedNote task={task} />
    </Panel>
  )
}

/** Skip a non-publishing Task with a reason (spec §3.2): the button and its dialog. */
function SkipControl({
  task,
  disabled = false,
  onChanged,
  onFailed,
}: { task: TaskEditorTask; disabled?: boolean } & Handlers) {
  const [skipping, setSkipping] = useState(false)
  const [reason, setReason] = useState('')
  const skip = api.marketing.task.skip.useMutation({
    onSuccess: () => {
      setSkipping(false)
      onChanged()
    },
    onError: onFailed('Could not skip'),
  })
  return (
    <>
      <AdminButton
        color="blue"
        variant="secondary"
        size="md"
        disabled={disabled || skip.isPending}
        onClick={() => setSkipping(true)}
      >
        Skip…
      </AdminButton>
      <ModalShell
        isOpen={skipping}
        onClose={() => setSkipping(false)}
        size="md"
        title="Skip this task?"
        subtitle="Say why, so the plan reads right later"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (reason.trim())
              skip.mutate({ taskId: task._id, reason: reason.trim() })
          }}
          className="space-y-3"
        >
          <label htmlFor="task-skip-reason" className="sr-only">
            Reason
          </label>
          <textarea
            id="task-skip-reason"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            placeholder="Not needed this edition because…"
            className={inputClass}
          />
          <div className="flex justify-end gap-2">
            <AdminButton
              color="blue"
              variant="secondary"
              size="sm"
              onClick={() => setSkipping(false)}
              disabled={skip.isPending}
            >
              Cancel
            </AdminButton>
            <AdminButton
              color="blue"
              size="sm"
              type="submit"
              disabled={!reason.trim() || skip.isPending}
            >
              Skip task
            </AdminButton>
          </div>
        </form>
      </ModalShell>
    </>
  )
}

function SkippedNote({ task }: { task: TaskEditorTask }) {
  if (task.status !== 'skipped') return null
  return (
    <p className="mt-4 text-sm text-gray-600 dark:text-gray-300">
      Skipped{task.skipReason ? `: ${task.skipReason}` : '.'}
    </p>
  )
}

/** A render step that has not landed yet, with the retry that completes it. */
function RetryAlert({
  children,
  error,
  busy,
  label,
  busyLabel,
  onRetry,
}: {
  children: React.ReactNode
  error: string | null
  busy: boolean
  label: string
  busyLabel: string
  onRetry: () => void
}) {
  return (
    <div
      role="alert"
      className="mb-4 space-y-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-100"
    >
      {children}
      {error && <p>{error}</p>}
      <AdminButton onClick={onRetry} disabled={busy} size="md">
        {busy ? busyLabel : label}
      </AdminButton>
    </div>
  )
}

function StudioSection({
  data,
  onChanged,
  onFailed,
}: { data: TaskEditorData } & Handlers) {
  const { task, siblings } = data
  const utils = api.useUtils()
  const attach = api.marketing.task.attachAsset.useMutation()
  const [retrying, setRetrying] = useState(false)
  const [handoffError, setHandoffError] = useState<string | null>(null)
  /** What the last successful retry completed, in words. */
  const [completed, setCompleted] = useState<string | null>(null)
  /** "Use an asset from the gallery" is open (#1166). */
  const [picking, setPicking] = useState(false)
  const recipients = siblings.filter(
    (sibling) =>
      sibling.kind === 'publishing' &&
      sibling.prerequisiteIds.includes(task._id),
  )
  const retryHandoff = async () => {
    setRetrying(true)
    setHandoffError(null)
    setCompleted(null)
    // What this retry is completing, as the page showed it pending.
    const handoff = task.handoffPending === true
    try {
      const current = await utils.marketing.task.get.fetch(
        { taskId: task._id },
        { staleTime: 0 },
      )
      if (!current.task.assetId)
        throw new Error(
          'The saved render is no longer available. Open the studio to render it again.',
        )
      const result = await attach.mutateAsync({
        taskId: task._id,
        taskRev: current.task._rev,
        assetId: current.task.assetId,
      })
      // The gallery's lists are refreshed on every answer: even a reported
      // failure may have changed the gallery before a later step failed.
      void utils.marketingAsset.list.invalidate()
      void utils.marketingAsset.filters.invalidate()
      if (result.handoffFailures.length > 0) {
        setHandoffError(
          [
            'Some publishing Tasks still need the image.',
            ...(result.handoffIssues ?? []),
            'Retry the handoff when it is resolved.',
          ].join(' '),
        )
      } else if (result.galleryFailed) {
        setHandoffError(
          'The image could not be saved to the asset gallery. Try again in a moment.',
        )
      } else {
        // The gallery only when THIS answer saved to it, whatever the
        // page showed pending: another retry may have saved it first.
        setCompleted(
          result.gallerySaved && handoff
            ? 'Image handoff completed, and the render is saved to the asset gallery.'
            : result.gallerySaved
              ? 'The render is saved to the asset gallery.'
              : handoff
                ? 'Image handoff completed.'
                : 'The render is attached to this Task.',
        )
      }
      onChanged()
    } catch (error) {
      setHandoffError(
        error instanceof Error
          ? error.message
          : 'Could not retry the image handoff.',
      )
    } finally {
      setRetrying(false)
    }
  }
  const params = new URLSearchParams({ task: task._id })
  // The studio opens on the Task's Format, the switch preset to it (§4).
  if (task.format) params.set('format', task.format)
  if (task.subject?.type === 'speaker' || task.subject?.type === 'sponsor') {
    params.set(task.subject.type, task.subject._id)
  }
  return (
    <Panel
      title="Studio render"
      aside={
        <div className="flex flex-wrap gap-2">
          <Link
            href={`/admin/marketing/studio?${params}`}
            className="inline-flex items-center rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-blue-700"
          >
            <PaintBrushIcon className="mr-1 size-4" />
            Open the promo studio
          </Link>
          <AdminButton
            variant="secondary"
            size="md"
            onClick={() => {
              setPicking((open) => !open)
              setCompleted(null)
            }}
            aria-expanded={picking}
          >
            <SwatchIcon className="mr-1 size-4" />
            Use an asset from the gallery
          </AdminButton>
          {task.status === 'open' && (
            <SkipControl
              task={task}
              onChanged={onChanged}
              onFailed={onFailed}
            />
          )}
        </div>
      }
    >
      {task.format && (
        <RenderFormat
          task={task}
          format={task.format}
          onChanged={onChanged}
          onFailed={onFailed}
        />
      )}
      {picking && (
        <TaskGalleryPicker
          taskId={task._id}
          taskRev={task._rev}
          onAttached={(asset, result) => {
            setPicking(false)
            setHandoffError(
              result.handoffFailures.length > 0
                ? [
                    'Some publishing Tasks still need the image.',
                    ...(result.handoffIssues ?? []),
                    'Retry the handoff when it is resolved.',
                  ].join(' ')
                : null,
            )
            // Said only when nothing is left waiting: a failure shows in the
            // handoff alert once the page reloads the Task.
            setCompleted(
              result.handoffFailures.length > 0
                ? null
                : recipients.length > 0
                  ? `${asset.title} from the asset gallery is attached to this Task. Publishing Tasks waiting for an image have it.`
                  : `${asset.title} from the asset gallery is attached to this Task.`,
            )
            onChanged()
          }}
        />
      )}
      {task.handoffPending && (
        <RetryAlert
          error={handoffError}
          busy={retrying}
          label="Retry handoff"
          busyLabel="Retrying handoff…"
          onRetry={() => void retryHandoff()}
        >
          <p className="font-medium">
            {task.fromGallery
              ? 'The image from the asset gallery is attached to this Task.'
              : 'The render is done and saved.'}{' '}
            The image has not reached all publishing Tasks listed below yet.
          </p>
          <p>
            Prerequisites are advisory: these publishing Tasks can publish
            without this image until the handoff succeeds.
          </p>
          {recipients.length > 0 && (
            <ul className="list-inside list-disc">
              {recipients.map((recipient) => (
                <li key={recipient._id}>
                  <Link
                    href={`/admin/marketing/tasks/${recipient._id}`}
                    className="underline underline-offset-2"
                  >
                    {recipient.title}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {task.galleryPending && (
            <p>It has not been saved to the asset gallery yet either.</p>
          )}
        </RetryAlert>
      )}
      {task.galleryPending && !task.handoffPending && (
        <RetryAlert
          error={handoffError}
          busy={retrying}
          label="Save to the gallery"
          busyLabel="Saving to the gallery…"
          onRetry={() => void retryHandoff()}
        >
          <p className="font-medium">
            The render is saved and attached to this Task, but it has not been
            saved to the asset gallery yet.
          </p>
        </RetryAlert>
      )}
      {/* A gallery pick's failure, before the reload shows it pending. */}
      {handoffError && !task.handoffPending && !task.galleryPending && (
        <p
          role="alert"
          className="mb-4 text-sm text-amber-800 dark:text-amber-200"
        >
          {handoffError}
        </p>
      )}
      {completed && !task.handoffPending && !task.galleryPending && (
        <p
          role="status"
          className="mb-4 text-sm text-green-700 dark:text-green-300"
        >
          {completed}
        </p>
      )}
      {task.assetUrl ? (
        <div>
          <p className="mb-2 text-sm text-green-700 dark:text-green-300">
            {task.fromGallery
              ? `From the asset gallery${task.fromGallery.title ? `: ${task.fromGallery.title}` : ''}; the image is attached to this task.`
              : 'Rendered; the image is attached to this task.'}
          </p>
          <img
            src={task.assetUrl}
            alt=""
            className="max-h-64 rounded-md border border-gray-200 dark:border-gray-700"
          />
        </div>
      ) : (
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Render the image in the studio
          {task.subject ? ` for ${task.subject.name}` : ''}, and choose
          &quot;Attach to Task&quot; below a render; or use an image from the
          asset gallery. Either completes this Task and passes the image to
          publishing Tasks that need it.
        </p>
      )}
      <SkippedNote task={task} />
    </Panel>
  )
}

/**
 * The Format the render is made in (docs/MARKETING_STUDIO_FORMATS_SPEC.md
 * §4): set from the posts it feeds, and the organizer's to change until the
 * render is made. The studio opens on it, and takes only a render in it.
 */
function RenderFormat({
  task,
  format,
  onChanged,
  onFailed,
}: { task: TaskEditorTask; format: StudioFormat } & Handlers) {
  const update = api.marketing.task.update.useMutation({
    onSuccess: onChanged,
    onError: onFailed('Could not change the Format'),
  })
  if (task.complete || task.status !== 'open')
    return (
      <p className="mb-4 text-sm text-gray-600 dark:text-gray-300">
        Format: {studioFormatLabel(format)}
      </p>
    )
  return (
    <div className="mb-4 max-w-xs">
      <label
        htmlFor="task-format"
        className="block text-xs font-medium text-gray-500 dark:text-gray-400"
      >
        Format
      </label>
      <select
        id="task-format"
        value={format}
        disabled={update.isPending}
        aria-describedby="task-format-hint"
        onChange={(e) =>
          update.mutate({
            taskId: task._id,
            rev: task._rev,
            format: studioFormatSchema.parse(e.target.value),
          })
        }
        className={clsx(inputClass, 'mt-1')}
      >
        {STUDIO_FORMAT_IDS.map((id) => (
          <option key={id} value={id}>
            {studioFormatLabel(id)}
          </option>
        ))}
      </select>
      <p
        id="task-format-hint"
        className="mt-1 text-xs text-gray-500 dark:text-gray-400"
      >
        The studio opens in this Format, and only a render in it can be
        attached.
      </p>
    </div>
  )
}

function OutreachSection({
  data,
  refreshing,
  refreshFailed,
  onChanged,
  onFailed,
}: {
  data: TaskEditorData
  refreshing: boolean
  refreshFailed: boolean
} & Handlers) {
  const { task, pages } = data
  const [draft, setDraft] = useState<{ body: string; rev: string } | null>(null)
  const [pick, setPick] = useState<{
    path: string
    custom: boolean
    rev: string
  } | null>(null)
  const [savedRevision, setSavedRevision] = useState<string | null>(null)
  const [sent, setSent] = useState(false)
  const [sendFailed, setSendFailed] = useState(false)
  const page = pick?.path ?? task.targetPage ?? ''
  const body = draft?.body ?? data.outreachBody ?? ''
  const issue = sitePathIssue(page)
  // Wait for the new read model after saving the destination: the default
  // message must contain the newly derived link before it can be sent.
  const waitingForPage = savedRevision !== null && task._rev === savedRevision
  const update = api.marketing.task.update.useMutation({
    onSuccess: () => {
      setSavedRevision(task._rev)
      setPick(null)
      onChanged()
    },
    onError: onFailed('Could not save destination'),
  })
  const send = api.marketing.task.sendOutreach.useMutation({
    onSuccess: () => {
      // Keep the action closed even before the refreshed Task arrives.
      setSent(true)
      onChanged()
    },
    onError: (error) => {
      setSendFailed(true)
      onFailed('Could not send outreach')(error)
      // A lost response may hide a committed send; a conflict means our
      // revision is stale. Refresh either way before the organizer retries.
      onChanged()
    },
  })
  const complete = sent || Boolean(task.messageId) || task.complete
  const busy =
    refreshing || waitingForPage || update.isPending || send.isPending
  const editable = !complete && task.status === 'open'
  const stale = draft !== null && draft.rev !== task._rev
  const stalePick = pick !== null && pick.rev !== task._rev
  return (
    <Panel
      title={TASK_KIND_LABELS[task.kind]}
      aside={
        editable ? (
          <SkipControl
            task={task}
            disabled={busy}
            onChanged={onChanged}
            onFailed={onFailed}
          />
        ) : null
      }
    >
      {complete ? (
        <p role="status" className="text-sm text-green-700 dark:text-green-300">
          <CheckCircleIcon className="mr-1 inline size-4" />
          Message sent{task.subject ? ` to ${task.subject.name}` : ''}. This
          task is complete.
        </p>
      ) : editable ? (
        <div className="space-y-4">
          <p className="text-sm text-gray-600 dark:text-gray-300">
            Send a message to {task.subject?.name ?? 'the task subject'} through
            the conference messaging system.
          </p>
          {sendFailed && refreshFailed && (
            <p
              role="alert"
              className="text-sm text-amber-700 dark:text-amber-300"
            >
              The send failed and we could not confirm the Task&apos;s current
              state. Your message is kept below. Try sending again.
            </p>
          )}
          <fieldset disabled={busy || draft !== null}>
            <PagePicker
              pages={pages}
              pageKey={
                pick?.custom
                  ? CUSTOM
                  : (pages.find((p) => p.path === page)?.key ?? CUSTOM)
              }
              targetPage={page}
              issue={issue}
              link={data.taggedLink}
              shortCode={task.shortCode}
              shortLinkOrigin={data.shortLinkOrigin}
              description="Save the destination to refresh the link and prefilled message."
              onChange={(path, custom) =>
                setPick({ path, custom, rev: pick?.rev ?? task._rev })
              }
            />
            {pick && (
              <div className="mt-3 flex gap-2">
                <AdminButton
                  color="blue"
                  size="sm"
                  disabled={busy || stalePick || issue !== null}
                  onClick={() =>
                    update.mutate({
                      taskId: task._id,
                      rev: pick.rev,
                      targetPage: page,
                    })
                  }
                >
                  Save destination
                </AdminButton>
                <AdminButton
                  color="blue"
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => setPick(null)}
                >
                  Reset destination
                </AdminButton>
              </div>
            )}
            {stalePick && (
              <p
                role="alert"
                className="mt-2 text-sm text-amber-700 dark:text-amber-300"
              >
                This task changed while you were choosing a destination. Reset
                the destination, then choose it again before saving.
              </p>
            )}
          </fieldset>
          <div>
            <label
              htmlFor="outreach-body"
              className="block text-sm font-medium text-gray-700 dark:text-gray-200"
            >
              Message
            </label>
            <textarea
              id="outreach-body"
              rows={9}
              maxLength={5000}
              value={body}
              disabled={busy || pick !== null || !data.outreachBody}
              onChange={(event) =>
                setDraft({
                  body: event.target.value,
                  rev: draft?.rev ?? task._rev,
                })
              }
              className={clsx(inputClass, 'mt-1')}
            />
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              {body.length}/5000 characters.{' '}
              {pick
                ? 'Save the destination before editing.'
                : 'Review the message before sending.'}
            </p>
            {draft && (
              <AdminButton
                className="mt-2"
                color="blue"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setDraft(null)}
              >
                Reset to template
              </AdminButton>
            )}
            {draft && (
              <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                Your edits are kept until you send or reset. Reset to the
                template before changing the destination.
              </p>
            )}
            {stale && (
              <p
                role="alert"
                className="mt-2 text-sm text-amber-700 dark:text-amber-300"
              >
                This task changed while you were editing. Copy your message,
                then reset to the latest template before sending.
              </p>
            )}
            {!data.outreachBody && (
              <p
                role="alert"
                className="mt-2 text-sm text-amber-700 dark:text-amber-300"
              >
                A matching subject and destination are needed to prepare this
                message.
              </p>
            )}
          </div>
          <AdminButton
            color="blue"
            size="md"
            disabled={
              busy ||
              pick !== null ||
              stale ||
              !body.trim() ||
              !data.outreachBody
            }
            onClick={() =>
              send.mutate({
                taskId: task._id,
                rev: draft?.rev ?? task._rev,
                body,
              })
            }
          >
            <PaperAirplaneIcon className="mr-1 size-4" />
            {send.isPending ? 'Sending…' : 'Send message'}
          </AdminButton>
        </div>
      ) : null}
      {task.instructions && (
        <p className="mt-3 text-sm whitespace-pre-wrap text-gray-800 dark:text-gray-100">
          {task.instructions}
        </p>
      )}
      <SkippedNote task={task} />
    </Panel>
  )
}

function Panel({
  title,
  aside,
  children,
}: {
  title: string
  aside?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section
      aria-label={title}
      className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900"
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <h2 className="text-base font-semibold text-gray-900 dark:text-white">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  )
}
