import { useEffect, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_BYTES_DESCRIPTION } from '@rh-sti/shared';
import type { StudentAccountStatus } from '@rh-sti/shared';

import { useDocumentObjectUrl } from '../components/applications/DocumentImage';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../components/ui/feedback';
import { VerifiedMark } from '../components/ui/VerifiedMark';
import type { WireProfilePhoto, WireStudentRecord } from '../features/accounts/types';
import { useSession } from '../features/auth/session';
import { useAccountStatus } from '../features/auth/use-account-status';
import {
  PROFILE_FIELDS,
  VERIFIED_FIELD_NOTE,
  buildProfilePayload,
  isVerifiedField,
  profileFromRecord,
  profileIsDirty,
  profileSaveGate,
  validateProfile,
  type ProfileValues,
} from '../features/student-account/profile-edit';
import { infoRow, officeRows } from '../features/student-account/profile-view';
import {
  useRemoveProfilePhoto,
  useSaveProfile,
  useUploadProfilePhoto,
} from '../features/student-account/use-profile';
import { useStudentRecord } from '../features/print-id/use-print-id';
import { isVerifiedAccount } from '../lib/status-presentation';

/**
 * The one refusal said before the server says it, because the request would otherwise be dropped
 * while still uploading rather than after - and a student who watches a bar fill and then fail
 * deserves to know which of the two happened. The ceiling is the API's own constant.
 */
const profilePhotoOversizeMessage = `The profile picture is larger than the limit of ${MAX_DOCUMENT_BYTES_DESCRIPTION}.`;

/**
 * Who the school says the student is, and the student's own hand on it.
 *
 * The roster row, not the application: this is the same record an administrator edits and the card
 * desk reads, reached through `GET /students/:studentId` and written through
 * `PATCH /students/:studentId/profile`, which the backend lets a student call for their own row and
 * for nobody else's. So a save here moves the truth rather than a copy of it, and the card printed
 * tomorrow carries the name corrected today.
 *
 * Four things are deliberately not inputs. The student number is the key the roster is matched on when
 * an account is verified, so a self-service edit would unhook the account from the person. The first
 * name, the last name and the birthday are the other three, and for the same reason one step earlier:
 * they are what that verification was made against, so the office corrects them - on this very route,
 * which is why the student's body still carries them and the API simply does not write them. The
 * emergency contact keeps the door the school chose for it - the application form - because that
 * answer is judged together with the paperwork it sits beside.
 *
 * The picture on this page is the account's avatar, not the photograph a card is printed from. The
 * two are separate rows, separate bytes and separate rules: what a reviewer approves for the card
 * stays what the printer uses, however the student decorates their own profile.
 */
export function StudentProfilePage(): ReactNode {
  const { user, student } = useSession();
  const record = useStudentRecord(student?.id);

  // The session's status is the one read at sign-in; this is the one the office has since changed,
  // so the tick on the picture cannot outlive the verdict it reports. Same rule, and same fallback,
  // as the application page.
  const { data: account } = useAccountStatus(student !== null);
  const accountStatus = account?.accountStatus ?? student?.accountStatus ?? null;

  if (!student) {
    return (
      <EmptyPanel>
        This login is not attached to a student record yet, so there is no profile to show. The
        office links a login to a roster row when they verify the account.
      </EmptyPanel>
    );
  }

  if (record.isLoading) return <LoadingPanel label="Loading your record." />;
  if (record.error) return <ErrorPanel error={record.error} context="your profile" />;
  if (!record.data) return <EmptyPanel>Your record could not be read.</EmptyPanel>;

  return (
    <div className="flex flex-col gap-5">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">Your profile</h1>
        <p className="mt-1 text-sm text-ink-muted">
          What the school holds about you. Correct the details that have changed - it lands on the
          record the office and the card desk both read.
        </p>
      </header>

      <ProfilePicture
        photo={record.data.profilePhoto}
        studentId={student.id}
        accountStatus={accountStatus}
      />
      <ProfileForm email={user?.email ?? ''} record={record.data} studentId={student.id} />

      <ReadonlyPanel record={record.data} />
    </div>
  );
}

/**
 * The avatar: what is stored, what is about to be, and the two ways to change it.
 *
 * The preview is the file still on the student&rsquo;s device, shown while its bytes are being sent, so
 * &ldquo;this is what will appear&rdquo; is answered before the server has agreed to anything. The stored
 * picture comes through `useDocumentObjectUrl` like every other image in the system, because the bytes
 * behind it are only reachable with the same bearer header and the same ownership check as the record.
 *
 * Only the size is checked here. A file that big is refused by the request handler before it is read at
 * all, so telling the student first saves an upload; a renamed GIF or a four-thousand-megapixel scan is
 * the server&rsquo;s judgement to name, and its sentence is what the panel below the picture shows.
 */
function ProfilePicture({
  photo,
  studentId,
  accountStatus,
}: {
  readonly photo: WireProfilePhoto | null;
  readonly studentId: string;
  readonly accountStatus: StudentAccountStatus | null;
}): ReactNode {
  const upload = useUploadProfilePhoto(studentId);
  const remove = useRemoveProfilePhoto(studentId);

  const stored = useDocumentObjectUrl(photo ? photo.contentPath : null);

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [fraction, setFraction] = useState<number | null>(null);
  const [declined, setDeclined] = useState<string | null>(null);

  // Made in an effect and revoked by that effect's own cleanup, so a StrictMode double mount cannot
  // strand a handle on somebody's face for the rest of the session.
  useEffect(() => {
    if (previewUrl === null) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const busy = upload.isPending || remove.isPending;
  const problem = upload.error ?? remove.error;

  function choose(event: ChangeEvent<HTMLInputElement>): void {
    const input = event.target;
    const file = input.files?.[0];
    // Cleared before anything else, so choosing the same corrected file a second time is still a
    // change event rather than silence.
    input.value = '';

    if (!file) return;

    if (file.size > MAX_DOCUMENT_BYTES) {
      setDeclined(profilePhotoOversizeMessage);
      setFraction(null);
      setPreviewUrl(null);
      return;
    }

    setDeclined(null);
    setFraction(0);
    setPreviewUrl(URL.createObjectURL(file));

    upload.mutate(
      { file, onProgress: setFraction },
      {
        // Either way the bytes never made it as far as a promise, so the preview goes and the stored
        // picture - which the successful write has just refreshed - comes back in its place.
        onSuccess: () => {
          setFraction(null);
          setPreviewUrl(null);
        },
        onError: () => {
          setFraction(null);
          setPreviewUrl(null);
        },
      },
    );
  }

  return (
    <section
      aria-labelledby="profile-photo-heading"
      className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
    >
      <h2 id="profile-photo-heading" className="text-base font-semibold text-ink">
        Profile picture
      </h2>
      <p className="text-sm text-ink-muted">
        This is the small round picture the school shows beside your name. It is not the photograph
        printed on your ID card, which stays whatever the office approved.
      </p>

      <div className="flex flex-wrap items-center gap-4">
        <span className="relative inline-flex size-28 shrink-0">
          <span className="inline-flex size-28 items-center justify-center overflow-hidden rounded-full border border-hairline bg-surface-muted text-sm text-ink-muted">
            {previewUrl ? (
              <img
                src={previewUrl}
                alt="The picture you have just chosen"
                className="size-full object-cover"
              />
            ) : stored.url ? (
              <img src={stored.url} alt="Your profile picture" className="size-full object-cover" />
            ) : stored.state === 'loading' ? (
              <span role="status">Loading</span>
            ) : stored.state === 'error' ? (
              <span aria-hidden>&mdash;</span>
            ) : (
              <span>None</span>
            )}
          </span>

          {/* The same rule as the admin lists and the student's own application: the mark says
              "verified", so no word is needed beside it. It rides the picture rather than the name
              because this page's identity is the picture - the student number it sits beside on the
              application page is not repeated here, and the header stays unmarked because it knows
              the student only from the sign-in snapshot. The ring is the separator from whatever
              photograph is underneath, and `empty:hidden` keeps it from leaving a white dot on a
              student the office has not answered. */}
          <span className="absolute -bottom-1 -right-1 flex items-center justify-center rounded-full bg-surface p-1 shadow-sm empty:hidden">
            {isVerifiedAccount(accountStatus) ? <VerifiedMark label="Account verified" /> : null}
          </span>
        </span>

        <div className="flex flex-col gap-2">
          <input
            id="profile-photo-file"
            type="file"
            accept="image/jpeg,image/png"
            onChange={choose}
            disabled={busy}
            className="sr-only"
          />
          <span className="flex flex-wrap items-center gap-3">
            <label
              htmlFor="profile-photo-file"
              className={`cursor-pointer rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50 ${
                busy ? 'cursor-not-allowed opacity-60' : ''
              }`}
            >
              {upload.isPending ? 'Uploading...' : photo ? 'Replace' : 'Choose a picture'}
            </label>
            {photo ? (
              <button
                type="button"
                onClick={() => {
                  setDeclined(null);
                  remove.mutate();
                }}
                disabled={busy}
                className="rounded-md border border-hairline bg-surface px-4 py-2 text-sm font-medium text-ink-muted transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-60"
              >
                {remove.isPending ? 'Removing...' : 'Remove'}
              </button>
            ) : null}
          </span>
          <p className="text-xs text-ink-muted">
            JPG or PNG, up to {MAX_DOCUMENT_BYTES_DESCRIPTION}.
            {photo ? ` Last changed ${new Date(photo.updatedAt).toLocaleDateString()}.` : ''}
          </p>
          {fraction !== null ? (
            <span
              role="progressbar"
              aria-label="Uploading your picture"
              aria-valuenow={Math.round(fraction * 100)}
              aria-valuemin={0}
              aria-valuemax={100}
              className="h-1.5 w-40 overflow-hidden rounded-full bg-surface-muted"
            >
              <span
                className="block h-full rounded-full bg-brand-600 transition-[width] duration-150"
                style={{ width: `${Math.max(2, Math.round(fraction * 100))}%` }}
              />
            </span>
          ) : null}
        </div>
      </div>

      {stored.state === 'error' ? (
        <ErrorPanel error={stored.error} context="your profile picture" />
      ) : null}
      {declined ? (
        <p
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-danger"
        >
          {declined}
        </p>
      ) : problem ? (
        <ErrorPanel error={problem} context="your profile picture" />
      ) : null}
      {!declined && !problem && upload.isSuccess && !upload.isPending ? (
        <p
          role="status"
          className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-success"
        >
          Your profile picture is on file.
        </p>
      ) : null}
    </section>
  );
}

/**
 * The editable half of the record, in one form with one button.
 *
 * The boxes are shut until the student asks for them. Everything on this card is a fact the office
 * already holds and the card desk prints, so a page that opens as a wall of inputs invites a keystroke
 * that was never meant as a correction; the pen says "nothing changes until you press this".
 *
 * The draft lives beside the record rather than inside it: a student who types and then navigates away
 * has made no claim, and one whose save was refused keeps exactly what they typed rather than what the
 * server threw back. The moment a save succeeds the draft is dropped and the page closes back to text,
 * so what is read is the row the database just returned - which is also what picks up a correction an
 * administrator made in the same minute.
 */
function ProfileForm({
  email,
  record,
  studentId,
}: {
  readonly email: string;
  readonly record: WireStudentRecord;
  readonly studentId: string;
}): ReactNode {
  const save = useSaveProfile(studentId);

  const [editing, setEditing] = useState(false);
  // `null` means "nothing typed since the last read", so the boxes show the record itself.
  const [draft, setDraft] = useState<ProfileValues | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [saved, setSaved] = useState(false);

  const values = draft ?? profileFromRecord(record, email);
  const errors = validateProfile(values);
  const baseline = profileFromRecord(record, email);
  const gate = profileSaveGate({ values, baseline, pending: save.isPending });
  const changed = profileIsDirty(values, baseline);

  function write(field: keyof ProfileValues, next: string): void {
    setDraft({ ...values, [field]: next });
    setSaved(false);
  }

  /** Back to the record, typed keystrokes and all. The save is refused by the same door. */
  function close(): void {
    setDraft(null);
    setAttempted(false);
    setSaved(false);
    setEditing(false);
  }

  return (
    <form
      aria-labelledby="profile-fields-heading"
      className="flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5"
      onSubmit={(event) => {
        event.preventDefault();
        setAttempted(true);
        if (!gate.allowed) return;

        save.mutate(buildProfilePayload(values), {
          onSuccess: () => {
            setDraft(null);
            setAttempted(false);
            setSaved(true);
            setEditing(false);
          },
        });
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="profile-fields-heading" className="text-base font-semibold text-ink">
          Your information
        </h2>

        {editing ? (
          <button
            type="button"
            onClick={close}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink-muted transition-colors hover:bg-surface-muted"
          >
            Cancel
          </button>
        ) : (
          <button
            type="button"
            onClick={() => {
              setSaved(false);
              setEditing(true);
            }}
            className="inline-flex items-center gap-2 rounded-md border border-brand-100 bg-surface px-3 py-1.5 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50"
          >
            <PenIcon />
            Edit
          </button>
        )}
      </div>

      {editing ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {PROFILE_FIELDS.map((spec) => {
            const inputId = `profile-${spec.field}`;

            // The name and the birthday are what the office matched the account against, so the edit
            // form refuses the hand: the box is drawn the size and shape of an input and filled with
            // text, which reads as a field the school holds rather than one that failed to load.
            if (isVerifiedField(spec.field)) {
              return (
                <div key={spec.field} className="flex flex-col gap-1.5 text-sm">
                  <span className="font-medium text-ink">{spec.label}</span>
                  <span className="rounded-md border border-hairline bg-surface-muted px-3 py-2 text-ink-muted">
                    {infoRow(spec.label, values[spec.field]).value}
                  </span>
                  <span className="text-xs text-ink-muted">{VERIFIED_FIELD_NOTE}</span>
                </div>
              );
            }

            const error = attempted ? errors[spec.field] : undefined;

            return (
              <label key={spec.field} htmlFor={inputId} className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium text-ink">
                  {spec.label}{' '}
                  {!spec.required ? (
                    <span className="font-normal text-ink-muted">(optional)</span>
                  ) : null}
                </span>
                <input
                  id={inputId}
                  name={spec.field}
                  type={spec.type}
                  autoComplete={spec.autoComplete}
                  value={values[spec.field]}
                  onChange={(event) => write(spec.field, event.target.value)}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={`${inputId}-note`}
                  className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
                    error ? 'border-red-300' : 'border-hairline'
                  }`}
                />
                <span id={`${inputId}-note`} className="text-xs text-ink-muted">
                  {error ? (
                    <span role="alert" className="text-danger">
                      {error}
                    </span>
                  ) : (
                    spec.note
                  )}
                </span>
              </label>
            );
          })}
        </div>
      ) : (
        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          {PROFILE_FIELDS.map((spec) => {
            // The same sentence the office panel uses for a fact the school does not hold yet.
            const row = infoRow(spec.label, values[spec.field]);

            return (
              <div key={spec.field}>
                <dt className="text-xs text-ink-muted">{row.label}</dt>
                <dd className="mt-0.5 text-ink">{row.value}</dd>
              </div>
            );
          })}
        </dl>
      )}

      {save.error ? <ErrorPanel error={save.error} context="your profile" /> : null}

      {editing ? (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={!changed || save.isPending}
            className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {save.isPending ? 'Saving...' : 'Save changes'}
          </button>

          {gate.reason ? (
            <p role="status" className="text-sm text-ink-muted">
              {gate.reason}
            </p>
          ) : changed ? null : (
            <p className="text-sm text-ink-muted">Nothing to save yet.</p>
          )}
        </div>
      ) : saved ? (
        <p role="status" className="text-sm text-success">
          Saved. Your record now says this.
        </p>
      ) : null}
    </form>
  );
}

/** The pen on the Edit button: a shape recognised where a word has to be read. */
function PenIcon(): ReactNode {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
    </svg>
  );
}

/** What the student reads but cannot write, and where the one exception is corrected. */
function ReadonlyPanel({ record }: { record: WireStudentRecord }): ReactNode {
  return (
    <section
      aria-labelledby="profile-office-heading"
      className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface p-5"
    >
      <h2 id="profile-office-heading" className="text-base font-semibold text-ink">
        Held by the office
      </h2>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
        {officeRows(record).map((row) => (
          <div key={row.label}>
            <dt className="text-xs text-ink-muted">{row.label}</dt>
            <dd className="mt-0.5 text-ink">{row.value}</dd>
          </div>
        ))}
      </dl>

      <p className="text-sm text-ink-muted">
        The student number identifies you on the roster, so only the registrar can change it. Your{' '}
        <Link to="/id-application" className="font-medium text-brand-700 underline">
          emergency contact
        </Link>{' '}
        is corrected on the application form, alongside the rest of the paperwork the office judges.
      </p>
    </section>
  );
}
