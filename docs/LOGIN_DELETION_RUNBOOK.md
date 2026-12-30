# Konf Login Deletion Runbook (#2359)

How a platform operator deletes a person's Konf login (`id.konf.app`) when the
person asks. One login is shared by all conferences that use Konf.

**Deleting a login cannot be undone.** If the person signs in again, they get a
new, empty login.

Use this only when both the API part and the Kontroll part of #2359 are live.
Before the first real request, delete a test login in production and look it up
by user id.

**Code:** `services/identity/src/data/members.ts` (`findLogin`, `deleteLogin`)

## Who and where

- **Only a platform operator** can do this (`user.delete` in
  [AUTHORIZATION.md](./AUTHORIZATION.md) §4). Organizers cannot.
- **Use only the API explorer in Kontroll** (`my.konf.app/explorer`). Do not use
  the CLI, a terminal or a saved query.
- Select **No tenant (operator lane)**. With an organization selected, the API
  refuses.
- Put values in the **Variables** box, not in the query text.
- Run one deletion per query.
- Send the lookup only from the explorer, which uses POST. Never put it or the
  address in a URL: a URL can end up in logs.

## 1. Log the request

Log it as in [PRIVACY_OPERATIONS.md](./PRIVACY_OPERATIONS.md) §5. **Answer within
30 days.** Requests go to hei@konf.app.

## 2. Look the login up

By email, or by user id. Give exactly one.

```graphql
query FindLogin($email: String, $userId: ID) {
  operatorFindLogin(email: $email, userId: $userId) {
    userId
    name
    email
    emailVerified
    createdAt
    newestSessionAt
    providers
    platformOperator
    organizations {
      id
      name
      role
      onlyOwner
    }
  }
}
```

```json
{ "email": "person@example.com" }
```

- **Nothing found:** ask which other address they may have signed in with. Case
  is ignored for the letters A–Z only, so type other letters as the person does.
- **Several logins** (addresses that differ only in letter case): confirm each
  one on its own, and pick by `userId`.
- **Two addresses, two logins:** confirm and delete each one on its own.

## 3. Confirm that the login is theirs

Do this before you delete anything.

- **They have the address on the login, and `emailVerified` is true:** reply to
  that address and require an answer. A request from another address proves
  nothing by itself.
- **They no longer have the address, or `emailVerified` is false:** ask them to
  sign out and sign in again at an agreed time. Run the lookup and check that
  `newestSessionAt` matches. If they use the login daily, do this twice.
- **The request does not fit the login** (created date, providers,
  organizations): require the signed-in check too.
- **Neither check works:** do not delete. Tell the person what you need.

Note how you confirmed it in the request log. Leave the user id out of that log:
next to a name, it identifies the person again after the deletion.

## 4. Organizations they own

If `onlyOwner` is true, another owner must take over first.

- **The organization has someone to take over:** an owner makes them owner in
  Kontroll. An operator can also run `operatorChangeMemberRole` (role `owner`)
  for a member, or `operatorInviteMember` for someone who is not a member. The
  invited person must accept before they are an owner.
- **There is nobody to hand over to:** a platform operator becomes owner first.
  Run `operatorInviteMember` with your own address and role `owner`, then accept
  the invitation. If you are already a member, run `operatorChangeMemberRole`.
- In the second case, **name a person who is responsible for the organization
  that is left** (closing it, billing). File an issue with that name before you
  delete. Do not put anything about the requester in the issue. The requester
  does not wait for that work.

Before you delete, run the lookup again and check that `onlyOwner` is false for
every organization. A pending invitation does not count.

If they are the only admin but not the only owner, or the only member, tell the
organization before you delete.

## 5. Invitations to an unverified address

The deletion removes invitations sent to the login's address **only if that
address is verified**. If `emailVerified` is false, they stay.

1. Require an answer from the address itself. Without it, leave the invitations.
2. Ask the person which organizations invited them.
3. Ask an owner of each to cancel the invitation in Kontroll. An admin can also
   do it, except for an invitation to become owner. With the invitation id, you
   can run `operatorCancelInvitation` yourself (`orgId` and `invitationId`).
4. Ask them to confirm that it is cancelled.

The API cannot search invitations by address. Tell the person that invitations
you could not find, and old records of them, can remain.

## 6. Delete

Use the `userId` from the lookup, and type the address on the login.

```graphql
mutation DeleteLogin($userId: ID!, $email: String!) {
  operatorDeleteLogin(userId: $userId, email: $email)
}
```

```json
{ "userId": "…", "email": "person@example.com" }
```

Check the values in the confirmation box. A successful run returns the deleted
user id.

It deletes the login, linked sign-in accounts, sessions, organization
memberships, browser push subscriptions and global speaker profile. It also
deletes invitations sent to the verified address, and the accepted, rejected and
cancelled invitations the person sent. Pending invitations they sent to others
stay valid, with you as the inviter. One audit row is written, with ids only.

### Refusals

Every refusal starts with "Nothing was deleted."

| Message                                          | What it means, and what to do                                                                                                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Give either an email or a user id, not both.     | Lookup only. Send one of the two.                                                                                                                                                  |
| No login has this user id and this email.        | A wrong id or address, or it is already deleted. Look it up again.                                                                                                                 |
| You cannot delete your own login.                | Another platform operator must do it.                                                                                                                                              |
| This login belongs to a platform operator.       | They must stop being an operator first. Another operator runs `revokeAll`, which also removes their sessions and memberships (except where they are the only owner), then deletes. |
| This login is the only owner of an organization. | See step 4. The message lists organization ids; the lookup shows the names.                                                                                                        |
| The login changed meanwhile; look it up again.   | Run step 2 again, then delete.                                                                                                                                                     |

"The API refused this for your role" means you are not on the operator lane, or
you are not a platform operator. After any other error, or no reply, look the
login up by user id before you try again.

## 7. Check the result

Run the lookup with `{ "userId": "…" }`. An empty list means the login is gone.
Do not check by email: the person may already have signed in again.

## What the deletion does not cover

Tell the person about the ones that apply.

- **Speaker records, talks and talk snapshots held by each conference.** The
  conference handles these: see the
  [speaker erasure runbook](./SPEAKER_ERASURE_RUNBOOK.md). If the person wants
  both:
  1. Delete the login.
  2. Wait at least a minute.
  3. Run the speaker erasure.
- **Older site sessions** (NextAuth, on a conference site). Deleting the login
  does not end them. Ask the person to sign out on each conference site. An
  unused session expires after 30 days.
- **Organizer lists held by a conference.** A conference that still lists them as
  organizer can give a new login access again. Ask that conference to change it.
- **Photos.** The deletion removes no image files. The speaker erasure runbook
  covers the speaker photo and tagged pictures.
- **What a conference has already published**, such as a past program. Ask that
  conference to remove name and photo.
- **Workshop login, attendee and volunteer records:** see
  [PRIVACY_OPERATIONS.md](./PRIVACY_OPERATIONS.md) §5.
- **Invite requests sent through the public form:** `eraseInviteRequests` with
  their address.
- **The security log** keeps internal ids, not names or addresses, for two years
  after each event, including the deletion.
- **Technical logs and database backups** keep their copies until they expire.

## 8. Answer the person

Within 30 days of the request. Say what was deleted, what remains and whom to
ask, and that the deletion cannot be undone. Do not say "we erased all your
data".
