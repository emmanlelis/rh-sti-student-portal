import { useEffect, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { Link } from 'react-router-dom';

import {
  EMPTY_CARD_BACK_DEFAULTS,
  FRAMING_ZOOM_STEP,
  MAX_DECISION_REASON_CHARACTERS,
  MAX_FRAMING_ZOOM,
  MIN_FRAMING_ZOOM,
  PRINT_EVENT_RESULTS,
  type CardBackDefaults,
  type CardFraming,
  type OicSignatureCell,
  type PrincipalSignature,
  type PrintEventResult,
} from '@rh-sti/shared';

import { useDocumentObjectUrl } from '../../components/applications/DocumentImage';
import { DocumentUpload } from '../../components/applications/DocumentUpload';
import { PhotoCropper } from '../../components/applications/PhotoCropper';
import { CardBackEditor } from '../../components/print-id/CardBackEditor';
import { IdCardFace } from '../../components/print-id/IdCardFace';
import { PrintSheet } from '../../components/print-id/PrintSheet';
import { StandingBackEditor } from '../../components/print-id/StandingBackEditor';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { VerifiedMark } from '../../components/ui/VerifiedMark';
import { displayName } from '../../features/accounts/account-list';
import { useApplicationDetail } from '../../features/applications/use-application';
import { PORTRAIT_CROP_ASPECT } from '../../features/applications/photo-crop';
import {
  EMPTY_PRINT_FORM,
  canSubmitPrint,
  printRequestBody,
  validatePrint,
  type PrintForm,
} from '../../features/id-records/card-actions';
import type { WireIdRecordQueueItem } from '../../features/id-records/types';
import {
  useCardBackDefaults,
  usePrintRecord,
  useSaveCardBack,
  useSaveCardBackDefaults,
  useSaveCardLrn,
  useSaveFraming,
} from '../../features/id-records/use-id-records';
import {
  cardBackIsDirty,
  cardBackRequestBody,
  EMPTY_STANDING_BACK_DRAFT,
  signatureToStore,
  standingBackIsDirty,
  standingBackRequestBody,
  standingDeskFrom,
  stampRowWith,
  type StampCell,
  type StandingBackDraft,
} from '../../features/print-id/card-back-desk';
import {
  FRAMING_BOXES,
  FRAMING_BOX_LABELS,
  framingBoxFor,
  framingFromPixelDrag,
  framingFromZoom,
  framingInEffect,
  framingIsDirty,
  framingRequestBody,
  panLimit,
  withFraming,
  type FramingBox,
} from '../../features/print-id/card-framing-desk';
import {
  blankCardFace,
  decidePreparation,
  type DeskStudent,
  missingRosterFields,
  previewFaceData,
  unissuedPreviewNotice,
} from '../../features/print-id/direct-preparation';
import {
  BRANDING_GAP,
  CARD_HEIGHT_MM,
  CARD_WIDTH_MM,
  EMPTY_DESK_FIELDS,
  LRN_MESSAGE,
  PRINT_CONTEXT_CLASS,
  PRINT_TARGETS,
  browserCanPrint,
  cardFaceData,
  cardSituation,
  facesFor,
  incompleteCardNotice,
  isLrn,
  lrnIsDirty,
  lrnToStore,
  missingCardFields,
  printGateFor,
  waitForImages,
  type CardBackDraft,
  type CardFaceData,
  type CardFramingDraft,
  type DeskTypedFields,
  type PrintTarget,
} from '../../features/print-id/print-layout';
import {
  useIssueCard,
  useStudentApplications,
  useStudentCards,
  useWaitingToPrint,
} from '../../features/print-id/use-print-id';
import {
  accountTone,
  applicationTone,
  formatStatusLabel,
  idRecordTone,
  isVerifiedAccount,
} from '../../lib/status-presentation';

/**
 * The print desk: find the student, prepare the card, put it through the printer.
 *
 * This is the office's screen for the two faces of one card, and it works on the student's own
 * request: an application the office approved, which already has a card cut from it or is about to
 * have one. The desk opens on the list of those requests, and the office can narrow that list by
 * name, Student Number or request number - the separate Student Number search that could start from a
 * roster row alone went on the owner's ruling of 2026-11-23 - so every card reached here comes
 * through the paperwork it was cut from.
 *
 * What the screen never does is decide where a card stands in its life. Whether this card may be
 * printed comes from `cardActionsFor`, which restates the print route's own preconditions; the one
 * write the preparation branch makes is the existing administrative issuance call, which enforces
 * the approved application, the verified account and the one-live-card rule for itself. When a
 * student cannot be given a card, this screen says which rule refused and links to the desk that can
 * decide it - it does not create an account, verify one, invent an application, or print around a
 * precondition.
 *
 * The card itself is drawn once, in millimetres, by `IdCardFace`: the preview and the printed sheet
 * are that component given the same data, so the only way a printout can disagree with what was
 * approved on screen is if the printer itself disagrees.
 */

type PrintPhase = 'idle' | 'preparing' | 'outcome';

type Stall = 'images' | 'no-dialogue' | null;

/**
 * One picture being dragged, as the pointer left it.
 *
 * The starting framing and the starting point are held for the whole gesture, so every move is
 * measured from the place the desk touched rather than from the last event the browser sent: a drag
 * that ran off the edge of the box, came back through the clamp, and then accumulated its way back
 * would leave the face somewhere the desk never pointed it.
 */
type FramingDrag = {
  readonly box: FramingBox;
  readonly from: CardFraming;
  readonly startX: number;
  readonly startY: number;
  /** The picture's own box on screen, transform included, which is what makes pixels into fractions. */
  readonly widthPx: number;
  readonly heightPx: number;
};

const PRINT_RESULT_LABELS: Record<PrintEventResult, string> = {
  printed_ok: 'Printed OK',
  printed_failed: 'Failed',
};

/**
 * What the pointer does over a framed card's pictures, and only over them.
 *
 * `touch-action: none` is the one that decides whether a drag is a drag at all: on a touchscreen the
 * browser claims a horizontal swipe for scrolling the preview out of the way, and the desk gets a
 * scrolled panel instead of a moved face. The hand is the promise that the picture can be taken.
 */
const FRAMING_POINTERS_STYLE =
  '[&_[data-card-picture]]:touch-none [&_[data-card-picture]]:select-none [&_[data-card-picture]]:cursor-grab [&_[data-card-picture]]:active:cursor-grabbing';

export function PrintIdPage(): ReactNode {
  const [waitingPage, setWaitingPage] = useState(1);
  // What is typed into the work list's box and what the list was last asked for, kept apart on
  // purpose: the read goes out when the office says so, not under their fingers, so a search does not
  // swap the row they are looking at halfway to the mouse.
  const [typedWaiting, setTypedWaiting] = useState('');
  const [waitingSearch, setWaitingSearch] = useState('');
  const [student, setStudent] = useState<DeskStudent | null>(null);
  const [cardId, setCardId] = useState<string | null>(null);
  const [target, setTarget] = useState<PrintTarget>('both');
  const [desk, setDesk] = useState<DeskTypedFields>(EMPTY_DESK_FIELDS);
  const [framingDraft, setFramingDraft] = useState<CardFramingDraft>({});
  const [backDraft, setBackDraft] = useState<CardBackDraft>({});
  // The school's own back is not somebody's card, so it survives moving between students: an office
  // that signs on a Monday and prints on a Tuesday is the same desk, and the panel that holds the ink
  // has to be the same panel.
  const [standingDraft, setStandingDraft] = useState<StandingBackDraft>(EMPTY_STANDING_BACK_DRAFT);
  const [phase, setPhase] = useState<PrintPhase>('idle');
  const [stall, setStall] = useState<Stall>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const sheetRef = useRef<HTMLDivElement | null>(null);
  const framingDragRef = useRef<FramingDrag | null>(null);
  /** The number the LRN box was last handed over with, which is what tells typing from prefill. */
  const lrnSeedRef = useRef<string | null>(null);

  const waiting = useWaitingToPrint(waitingPage, waitingSearch);
  const cards = useStudentCards(student?.id);
  const applications = useStudentApplications(student?.id);
  const standingQuery = useCardBackDefaults();
  const items = cards.data?.items ?? [];
  const record: WireIdRecordQueueItem | undefined =
    items.find((item) => item.id === cardId) ?? items[0];

  const preparation = student
    ? decidePreparation({
        student,
        applications: applications.data?.items ?? [],
        cards: items,
      })
    : null;

  /**
   * The application whose pictures and printed snapshot the card carries.
   *
   * A cut card names its own application, and that answer wins. Before a card exists the desk looks
   * only at the application the issuance route would accept - an approved first issue - so the
   * preview, the uploads and the eventual card are all drawn from one row rather than from three
   * guesses about which application the office meant.
   */
  const activeApplicationId =
    record?.applicationId ?? (preparation?.kind === 'issue' ? preparation.application.id : null);

  const detail = useApplicationDetail(activeApplicationId ?? undefined);
  const application = detail.data?.application;

  // The two pictures the card reserves room for: fetched once each, through the same bearer request
  // every private image needs, and shared by the preview, the upload widget and the sheet. No stored
  // path reaches an `src`, and no copy of the card is drawn from different bytes.
  const photo = useDocumentObjectUrl(application?.documents.photo?.contentPath ?? null);
  const signature = useDocumentObjectUrl(application?.documents.signature?.contentPath ?? null);
  const imageUrls = { photo: photo.url, signature: signature.url };

  const print = usePrintRecord();
  const issue = useIssueCard();
  const saveFraming = useSaveFraming();
  const saveCardBack = useSaveCardBack();
  const saveLrn = useSaveCardLrn();
  const saveStandingBack = useSaveCardBackDefaults();

  /**
   * What every card on this screen falls back to, and what the office is about to make it fall back to.
   *
   * Three values because there are three questions. `standingStored` is what the school's record says
   * right now, and it is the only thing the standing panel's Save button is measured against.
   * `standingDesk` adds what the office has typed or drawn but not saved. `standing` is that desk
   * reduced to what a card reads - absences and all - and it is the value every card face on this
   * screen is resolved against, so an ink drawn but not yet saved is on the preview exactly as an ink
   * saved is, and a card saved beside it stores nothing rather than a copy.
   *
   * Before the read answers, all three are an unsigned school with no standing term, which is precisely
   * the card this screen printed before the panel existed.
   */
  const standingStored: CardBackDefaults = standingQuery.data?.defaults ?? EMPTY_CARD_BACK_DEFAULTS;
  const standingDesk = standingDeskFrom(standingStored, standingDraft);
  const standing = standingBackRequestBody(standingDesk);

  // The print rules that hide the rest of the application are armed for as long as this screen is
  // open, and only for as long as it is open.
  useEffect(() => {
    document.body.classList.add(PRINT_CONTEXT_CLASS);
    return () => {
      document.body.classList.remove(PRINT_CONTEXT_CLASS);
    };
  }, []);

  /**
   * Show the number this card was printed with, in the box that prints it.
   *
   * Since 2026-11-24 the Learner Reference Number lives on the card row, and the student's virtual ID
   * reads that column - so a desk that picks up a card already keyed has to see the keyed number, or it
   * prints the next card of that student from an empty box and saves an absence over the number that
   * exists.
   *
   * Three deliberate narrowings, each for a way a naive prefill is worse than none:
   *
   * - it runs on the card's identity changing, not on every render, because the re-read that follows a
   *   save carries the number the desk just typed and the box must not be rewritten under their fingers;
   * - an empty box always takes the stored number, which is what a fresh selection hands over;
   * - a box holding characters takes it only when those characters are the ones this desk was *given*,
   *   not the ones it typed. That is what lets an office key a number, cut the card and print it in one
   *   sitting (the box is still theirs when the row appears), while switching to a second card of the
   *   same student shows that card's number rather than the first one's - and offering it for a save.
   *
   * Blanking a stored number stays a deliberate act: delete the characters, press Save. The effect never
   * sees an empty box that it is about to overwrite.
   */
  useEffect(() => {
    const stored = record?.lrn ?? '';
    const handedOver = lrnSeedRef.current;
    lrnSeedRef.current = stored;
    setDesk((current) => {
      if (current.lrn === stored) return current;
      return current.lrn === '' || current.lrn === handedOver ? { lrn: stored } : current;
    });
  }, [record?.id]);

  /**
   * The card as it would be printed. Only a card that exists can be printed, so only it has one.
   *
   * The desk's typing goes in as its own argument because the box can hold a number the row does not
   * carry yet, or belong to a card with no row at all; the same object feeds the preview two lines
   * below, which is what makes the number on the screen the number on paper.
   * The framing draft rides along for the same reason: a face the desk has dragged but not saved is
   * drawn, gated, and printed with that drag on it, because the preview and the sheet are built from
   * this one object. So does the back draft - the name typed, the row overtyped and the flourish not
   * yet saved are on the card the moment they are made, and nowhere else until the desk presses Save.
   */
  const card: CardFaceData | null = record
    ? cardFaceData(record, application, imageUrls, desk, framingDraft, backDraft, standing)
    : null;

  /**
   * The card as the desk sees it, which is drawn for every selected student.
   *
   * A student with no card yet gets the same two faces with the fields the roster and the
   * application supply, and the room the two pictures will occupy left empty. That is the point of
   * the preview: it shows what is missing while there is still time to fetch it, and it is the same
   * component the sheet prints, so it cannot flatter the card.
   *
   * And with nobody selected it is the template - these faces with nothing on them - because the card
   * is what the desk is working towards, and a column that only appears once a request is chosen
   * leaves the operator staring at half a screen.
   */
  const preview: CardFaceData =
    card ??
    (student
      ? previewFaceData(student, application, imageUrls, desk, standing)
      : blankCardFace(desk, standing));

  const missing = card ? missingCardFields(card) : [];
  const gate = printGateFor(record);
  const printable = gate.allowed && card !== null && missing.length === 0;

  /**
   * Whether the two pictures on this card may be moved, and whether moving them is unsaved.
   *
   * `gate.allowed` is the same lifecycle answer the Print button is gated on, which is also what the
   * framing route enforces against a locked row: a card that has been handed over, superseded or
   * withdrawn is closed, and offering a drag on it would let the desk position a face carefully
   * before being refused. So the controls appear exactly when the card can accept them.
   *
   * The back editor is gated on the same answer, because the back route re-reads the same lifecycle:
   * a name typed onto a handed-over card is a name the office would have to be told it cannot keep.
   */
  const frameable = gate.allowed && card !== null;
  const framingDirty = frameable && record !== undefined && framingIsDirty(record, card);
  const backDirty = frameable && record !== undefined && cardBackIsDirty(record, card, standing);
  // Measured against what the school's record holds, not against what the desk is showing: an ink
  // typed but not saved is exactly the difference the button is for.
  const standingDirty = standingBackIsDirty(standingDesk, standingStored);
  /** Either the school's back did not arrive, or the office's answer to it did not stick. */
  const standingError = saveStandingBack.isError
    ? saveStandingBack.error
    : standingQuery.isError
      ? standingQuery.error
      : null;

  // Complained about while it is being typed, not only when the print is refused: a half-typed LRN
  // prints as a wrong number, and the box is the only place left that can still say so.
  const lrnLooksWrong = desk.lrn.trim().length > 0 && !isLrn(desk.lrn);
  /**
   * Whether this card's row is missing the number in the box.
   *
   * Not gated on `frameable`, and that is the whole point of the write: a card that has been handed
   * over, superseded or withdrawn is closed to a drag and to a signature, but the number the office
   * learns the day the student comes back for their plastic still has to go onto it - which is the
   * card whose virtual ID was printing an empty LRN line in the first place.
   */
  const lrnDirty = record !== undefined && lrnIsDirty(record.lrn, desk.lrn);

  function selectStudent(item: DeskStudent | null): void {
    setStudent(item);
    setCardId(null);
    // An LRN belongs to one student. Carrying it to the next one is how a correct-looking card
    // gets printed with somebody else's number on it, and nothing on the card would look wrong.
    setDesk(EMPTY_DESK_FIELDS);
    // A framing belongs to one card, for the same reason: an unsaved drag follows the desk to the
    // next student, it positions that student's face at the last one's offsets.
    setFramingDraft({});
    // And so does the back. A name, a school year and a flourish that travelled to the next record
    // would print the previous Principal's signature over somebody else's card - and look right.
    setBackDraft({});
    setPhase('idle');
    setStall(null);
    setNotice(null);
    issue.reset();
    print.reset();
    saveFraming.reset();
    saveCardBack.reset();
    saveLrn.reset();
  }

  /**
   * Cut the card, through the office's own issuance route.
   *
   * The call is the one the API already exposes and already guards: approved `new` application,
   * verified account, no live card for the student, all re-read under row locks. It is idempotent by
   * application, so pressing this twice - or two clerks pressing it at once - yields the card that
   * exists rather than a second one. Nothing here releases or marks ready: the card arrives
   * `pending_print` and the print attempt is the next decision, made separately.
   */
  function pressPrepare(applicationId: string): void {
    issue.mutate(
      { applicationId },
      {
        onSuccess: (result) => {
          setNotice(
            `Card ${result.record.idNumber} cut from the approved application. It is pending print.`,
          );
        },
      },
    );
  }

  /**
   * Put the card on paper, then ask what came out of the machine.
   *
   * The wait before `print()` is the part that cannot be skipped: the sheet is laid out around the
   * same two photographs the preview shows, and a dialogue opened while one of them is still
   * decoding prints a card with a blank where a face should be. Nothing is written here - the
   * attempt exists only once the operator answers the panel below.
   */
  async function pressPrint(): Promise<void> {
    if (!record || phase === 'preparing') return;

    setPhase('preparing');
    setStall(null);
    setNotice(null);

    const settled = await waitForImages(
      () =>
        Array.from(sheetRef.current?.querySelectorAll('img') ?? []).map((image) => ({
          complete: image.complete,
          naturalWidth: image.naturalWidth,
        })),
      (milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
    );

    if (!settled) {
      setPhase('idle');
      setStall('images');
      return;
    }

    if (!browserCanPrint(window.print)) {
      setPhase('idle');
      setStall('no-dialogue');
      return;
    }

    window.print();
    setPhase('outcome');
  }

  function submitOutcome(form: PrintForm): void {
    if (!record) return;

    print.mutate(
      { recordId: record.id, body: printRequestBody(form) },
      {
        onSuccess: (result) => {
          setPhase('idle');
          setNotice(
            `Print recorded for ${record.fullName} (${record.idNumber}): attempt ${result.event.attempt}, ${formatStatusLabel(result.event.result)}.`,
          );
          // The number that just went through the machine is the number on the plastic, so it is
          // keyed onto the row in the same breath the run is recorded. The print route carries only
          // what came out of the printer, so the desk's LRN travels as its own write - and a run
          // whose number nobody saved is exactly the card that shows an empty LRN line at home.
          if (lrnDirty && isLrn(desk.lrn)) {
            saveLrn.mutate({ recordId: record.id, lrn: lrnToStore(desk.lrn) });
          }
        },
      },
    );
  }

  const chosen = PRINT_TARGETS.find((option) => option.value === target);

  /**
   * The desk's hand on one of the card's two pictures.
   *
   * The pointer may land on the ink, on the caption above it, or on the card between two bands; only
   * the first is something to move, and which box it belongs to is the face's own answer
   * (`data-card-picture`), not a guess from where on the card the click fell. The box is measured
   * once, here, in the pixels the desk is looking at, because the drag that follows has to be
   * divided by that measure to become the fraction of the box the model stores.
   */
  function beginFramingDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!frameable || !card) return;

    const picture = pictureUnder(event.target);
    const box = framingBoxFor(picture?.dataset.cardPicture);
    if (!picture || !box) return;

    const bounds = picture.getBoundingClientRect();
    framingDragRef.current = {
      box,
      from: framingInEffect(card, box),
      startX: event.clientX,
      startY: event.clientY,
      widthPx: bounds.width,
      heightPx: bounds.height,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  /** Move that picture by the distance the pointer has travelled since it was touched. */
  function moveFramingDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    const drag = framingDragRef.current;
    if (!drag) return;

    const framing = framingFromPixelDrag(drag.from, drag.box, {
      dxPx: event.clientX - drag.startX,
      dyPx: event.clientY - drag.startY,
      widthPx: drag.widthPx,
      heightPx: drag.heightPx,
    });
    setFramingDraft((draft) => withFraming(draft, drag.box, framing));
  }

  function endFramingDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!framingDragRef.current) return;

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    framingDragRef.current = null;
  }

  function setFramingZoom(box: FramingBox, zoom: number): void {
    if (!card) return;
    const next = framingFromZoom(framingInEffect(card, box), box, zoom);
    setFramingDraft((draft) => withFraming(draft, box, next));
  }

  /** Put one picture back the way the student left it - in the preview, until it is saved. */
  function resetFraming(box: FramingBox): void {
    setFramingDraft((draft) => withFraming(draft, box, null));
  }

  /**
   * Store where the two pictures sit, on this card.
   *
   * The body is built from the same resolved data the preview drew, so what is sent is what was
   * looked at; the server clamps it again and answers with the framing the row holds. The draft is
   * dropped on success because the row is the authority from that moment - if the office narrowed a
   * pan to fit the card's own slack, the desk should be looking at the number that was kept rather
   * than the one it asked for.
   */
  function pressSaveFraming(): void {
    if (!record || !card) return;

    saveFraming.mutate(
      { recordId: record.id, framing: framingRequestBody(card) },
      {
        onSuccess: (result) => {
          setFramingDraft({});
          setNotice(
            `Framing saved on ${result.record.idNumber}. Every later print of this card puts both pictures where the desk left them.`,
          );
        },
      },
    );
  }

  /** The name in the box, before it is saved. Anything the desk did not type is the school's answer. */
  function setBackName(name: string): void {
    setBackDraft((draft) => ({ ...draft, principalName: name }));
  }

  /**
   * The strokes the pad committed, before they are saved.
   *
   * Reduced through `signatureToStore`, which is where the standing-default rule does its work: an ink
   * that is the school's own hand stores nothing on this card, so the card keeps following the school
   * when the school signs again next year. An empty pad is the same answer for a different reason -
   * the desk cleared it, and the card has no ink of its own to claim.
   */
  function setBackInk(ink: PrincipalSignature): void {
    setBackDraft((draft) => ({ ...draft, principalSignature: signatureToStore(ink, standing) }));
  }

  /**
   * Store what the office wrote on the back, on this card.
   *
   * The body is built from the resolved card the preview drew, so the name, the grid and the ink the
   * desk looked at are the name, grid and ink that get sent - all three every time, which is what
   * keeps a card from carrying this save's Principal and an earlier one's signature. The draft goes
   * away on success for the reason the framing draft does: from that moment the row is the authority,
   * and the row holds the trimmed words rather than the half-typed ones.
   */
  function pressSaveCardBack(): void {
    if (!record || !card) return;

    saveCardBack.mutate(
      { recordId: record.id, back: cardBackRequestBody(card, standing) },
      {
        onSuccess: (result) => {
          setBackDraft({});
          setNotice(
            `The back of ${result.record.idNumber} is saved. Every later print of this card carries what is on it now: its own marks where the office wrote them, and the school's standing back wherever it wrote nothing.`,
          );
        },
      },
    );
  }

  /**
   * Store the number in the box, on this card.
   *
   * The body is the trimmed box or `null` for an empty one, which is the row's own way of saying nobody
   * keyed it - and the answer that makes a correction stick rather than leave the old digits printed on
   * the student's virtual ID. The desk treats the row as the authority from the moment the write
   * answers, so it records what was stored as the value the box was handed.
   */
  function pressSaveLrn(): void {
    if (!record) return;

    saveLrn.mutate(
      { recordId: record.id, lrn: lrnToStore(desk.lrn) },
      {
        onSuccess: (result) => {
          lrnSeedRef.current = result.record.lrn ?? '';
          setNotice(
            result.record.lrn === null
              ? `${result.record.idNumber} is saved with no Learner Reference Number. Its virtual ID prints the LRN line empty.`
              : `${result.record.idNumber} now carries ${result.record.lrn}. The student’s virtual ID prints that number, and so does every later card of theirs until it is changed here.`,
          );
        },
      },
    );
  }

  /**
   * The school's ink, before it is saved.
   *
   * Stored whole rather than reduced, because this is the record the reductions are measured against:
   * an empty pad here is the school having no standing hand, which is the one way a rule on a card can
   * end up printing unsigned.
   */
  function setStandingInk(
    which: 'principalSignature' | 'oicSignature',
    ink: PrincipalSignature,
  ): void {
    setStandingDraft((draft) => ({ ...draft, [which]: ink }));
  }

  function setStandingCell(row: number, cell: StampCell, value: string): void {
    setStandingDraft((draft) => ({
      ...draft,
      stampRows: stampRowWith(standingDesk.stampRows, row, cell, value),
    }));
  }

  /** Which boxes of the grid the Officer's mark prints in. Boxes, not a name - the ink is the same. */
  function setStandingOicCells(cells: readonly OicSignatureCell[]): void {
    setStandingDraft((draft) => ({ ...draft, oicCells: cells }));
  }

  /**
   * Store what the school signs, for every card that says nothing of its own.
   *
   * All four fields travel together because a card prints all four of them together, and the body is
   * built from the desk the office is looking at - so the year typed above the ink drawn beside it, and
   * the box that ink was aimed into, arrive in one write, and no card is ever stamped for this term
   * under last Principal's signature. The draft is dropped on success for the standing record's own
   * reason: the four values are now the ones the database holds, and the panels should say so rather
   * than keep a copy of what was asked.
   */
  function pressSaveStandingBack(): void {
    saveStandingBack.mutate(standingBackRequestBody(standingDesk), {
      onSuccess: () => {
        setStandingDraft(EMPTY_STANDING_BACK_DRAFT);
        setNotice(
          'The school’s standing back is saved. Every card that was never signed by hand now prints this signature, this Officer in Charge and these school years.',
        );
      },
    });
  }

  /**
   * Ask the work list for one thing, from its first page.
   *
   * The narrowing happens server-side over the whole set rather than in the twenty rows this page
   * holds, because an approved request on page four is as printable as one on page one.
   */
  function submitWaitingSearch(event: FormEvent): void {
    event.preventDefault();
    setWaitingPage(1);
    setWaitingSearch(typedWaiting.trim());
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">Print ID</h1>
          <p className="mt-1 text-sm text-ink-muted">
            Choose an approved request, prepare the card, and print it at {CARD_WIDTH_MM}mm &times;{' '}
            {CARD_HEIGHT_MM}mm.
          </p>
        </div>
      </header>

      {notice ? (
        <p
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-success"
        >
          {notice}
        </p>
      ) : null}

      {/* Two columns, because the desk types on one half of a card while it looks at the other. The
          two faces hold still on the left - `lg:sticky`, with a scroll of their own for a window
          shorter than the panel - and everything the office works through scrolls past on the right.
          Below `lg` there is no room for both, and the faces simply sit above the desk's work. */}
      <div className="flex flex-col items-start gap-5 lg:flex-row">
        <div className="flex w-full flex-col gap-3 lg:sticky lg:top-4 lg:max-h-[calc(100dvh_-_2rem)] lg:w-[32rem] lg:shrink-0 lg:overflow-y-auto">
          <Section title="The card, as it will print">
            {student && !record && applications.isPending ? (
              <LoadingPanel label="Loading what the card would carry." />
            ) : null}

            <div className="flex flex-wrap gap-4">
              {(['front', 'back'] as const).map((face) => (
                <figure key={face} className="flex flex-col gap-1.5">
                  <figcaption className="text-xs font-semibold tracking-wide text-ink-muted uppercase">
                    {face}{' '}
                    <span className="font-normal normal-case">
                      {record
                        ? facesFor(target).includes(face)
                          ? '· in this print'
                          : '· not in this print'
                        : '· preview only'}
                    </span>
                  </figcaption>
                  <div
                    onPointerDown={beginFramingDrag}
                    onPointerMove={moveFramingDrag}
                    onPointerUp={endFramingDrag}
                    onPointerCancel={endFramingDrag}
                    className={`max-w-full overflow-x-auto rounded-lg border border-hairline bg-surface-muted p-2 ${
                      frameable ? FRAMING_POINTERS_STYLE : ''
                    }`}
                  >
                    <IdCardFace face={face} card={preview} />
                  </div>
                </figure>
              ))}
            </div>

            <p className="text-xs text-ink-muted">
              Each face is {CARD_WIDTH_MM}mm &times; {CARD_HEIGHT_MM}mm on screen and on paper - the
              same component the sheet prints, at the size the card is cut.
            </p>

            {frameable && card ? (
              <div className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface-muted p-3">
                <div className="flex flex-col gap-1">
                  <p className="text-sm font-semibold text-ink">Position the two pictures</p>
                  <p className="text-xs text-ink-muted">
                    A face taken too close to the camera, a signature that drifted to one side of
                    the strip: drag either picture on the card above, or move the slider. This
                    changes where the card looks at the student&rsquo;s upload, never the upload
                    itself - and it is kept only when it is saved below, so a card printed before
                    that prints this position once and forgets it.
                  </p>
                </div>

                {FRAMING_BOXES.map((box) => {
                  const framing = framingInEffect(card, box);
                  return (
                    <div key={box} className="flex flex-wrap items-center gap-3">
                      <span className="w-24 text-sm font-medium text-ink">
                        {FRAMING_BOX_LABELS[box]}
                      </span>
                      <label
                        htmlFor={`framing-zoom-${box}`}
                        className="flex items-center gap-2 text-xs text-ink-muted"
                      >
                        Zoom
                        <input
                          id={`framing-zoom-${box}`}
                          type="range"
                          min={MIN_FRAMING_ZOOM}
                          max={MAX_FRAMING_ZOOM}
                          step={FRAMING_ZOOM_STEP}
                          value={framing.zoom}
                          onChange={(event) => setFramingZoom(box, Number(event.target.value))}
                          className="w-40"
                        />
                      </label>
                      <span className="w-12 text-xs tabular-nums text-ink">
                        {framing.zoom.toFixed(2)}&times;
                      </span>
                      <button
                        type="button"
                        onClick={() => resetFraming(box)}
                        className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-xs font-semibold text-ink transition-colors hover:bg-brand-50/60"
                      >
                        Reset
                      </button>
                      <span className="text-xs text-ink-muted">{framingHint(card, box)}</span>
                    </div>
                  );
                })}

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={pressSaveFraming}
                    disabled={!framingDirty || saveFraming.isPending}
                    className="rounded-md border border-brand-600 bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-muted disabled:text-ink-muted"
                  >
                    {saveFraming.isPending
                      ? 'Saving the framing…'
                      : framingDirty
                        ? 'Save framing'
                        : 'Nothing to save'}
                  </button>

                  <p className="max-w-md text-xs text-ink-muted">
                    {framingDirty
                      ? 'The card above is not the card this record holds yet.'
                      : 'This card prints exactly where its record says the pictures go.'}
                  </p>
                </div>

                {saveFraming.isError ? (
                  <ErrorPanel
                    error={saveFraming.error}
                    context={`the framing of ${record?.idNumber ?? 'this card'}`}
                  />
                ) : null}
              </div>
            ) : null}

            {card ? (
              missing.length > 0 ? (
                <p
                  role="alert"
                  className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-warning"
                >
                  {incompleteCardNotice(missing)}
                </p>
              ) : (
                <p className="text-sm text-success">
                  Every field this card carries is filled in, and both pictures are on file.
                </p>
              )
            ) : student ? (
              <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-warning">
                {unissuedPreviewNotice({
                  studentNumber: student.studentNumber,
                  missingRoster: missingRosterFields(student),
                  missingPictures: [
                    photo.url ? null : 'a photograph is not on file',
                    signature.url ? null : 'a signature is not on file',
                  ].filter((part): part is string => part !== null),
                })}
              </p>
            ) : (
              <p className="text-sm text-ink-muted">
                Nobody is chosen yet, so the faces above carry nothing but the school. Choose an
                approved request from the list beside them and the student&rsquo;s record fills them
                in - the layout you see now is the layout the card is cut with.
              </p>
            )}

            <p className="text-xs text-ink-muted">{BRANDING_GAP}</p>
          </Section>
        </div>

        <div className="flex w-full min-w-0 flex-1 flex-col gap-5">
          {/* The hand-off from Review, and since 2026-11-23 the only way onto this desk: the approved
              requests the desk still owes a printed card for - none cut yet, or cut and not printed.
              Choosing one feeds the preparation below, so the list never cuts or prints on its own. */}
          <Section title="Waiting to print">
            <form onSubmit={submitWaitingSearch} className="flex flex-wrap items-center gap-2">
              <label className="text-sm text-ink" htmlFor="waiting-search">
                Search
              </label>
              <input
                id="waiting-search"
                type="search"
                value={typedWaiting}
                onChange={(event) => setTypedWaiting(event.target.value)}
                placeholder="Name, number or request"
                className="w-52 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
              />
              <button
                type="submit"
                className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-brand-50"
              >
                Go
              </button>
              {waitingSearch ? (
                <button
                  type="button"
                  onClick={() => {
                    setTypedWaiting('');
                    setWaitingSearch('');
                    setWaitingPage(1);
                  }}
                  className="text-sm text-ink-muted underline"
                >
                  Show all
                </button>
              ) : null}
            </form>

            {waiting.isLoading ? (
              <LoadingPanel label="Loading the approved requests still waiting for a card." />
            ) : null}
            {waiting.isError ? (
              <ErrorPanel error={waiting.error} context="the waiting-to-print list" />
            ) : null}

            {waiting.data && waiting.data.items.length === 0 ? (
              <EmptyPanel>
                {waitingSearch
                  ? `No request waiting for a card matches “${waitingSearch}”. Its card may already be printed, its request may not be approved, or its student may hold another card.`
                  : 'Nothing is waiting. Every approved request has its card already printed or has not been approved yet.'}
              </EmptyPanel>
            ) : null}

            {waiting.data && waitingSearch && waiting.data.items.length > 0 ? (
              <p className="text-xs text-ink-muted">
                {waiting.data.total} of the requests still waiting for a card match
                {' “'}
                {waitingSearch}
                {'.”'}
              </p>
            ) : null}

            {waiting.data && waiting.data.items.length > 0 ? (
              <>
                <ul className="flex flex-col gap-2">
                  {waiting.data.items.map((row) => (
                    <li key={row.applicationId}>
                      <button
                        type="button"
                        aria-pressed={student?.id === row.student.id}
                        onClick={() => selectStudent(row.student)}
                        className={`flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-left transition-colors ${
                          student?.id === row.student.id
                            ? 'border-brand-500 bg-brand-50'
                            : 'border-hairline bg-surface hover:bg-brand-50/60'
                        }`}
                      >
                        <span className="flex flex-col">
                          <span className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                            {displayName(row.student)}
                            {isVerifiedAccount(row.student.accountStatus) ? <VerifiedMark /> : null}
                          </span>
                          <span className="text-xs text-ink-muted">
                            {row.student.studentNumber}
                            {row.student.course ? ` · ${row.student.course}` : ''}
                            {row.student.yearLevel ? ` · Year ${row.student.yearLevel}` : ''} ·{' '}
                            {row.applicationNumber}
                          </span>
                        </span>

                        <span className="flex flex-col items-end gap-1">
                          <AccountState item={row.student} />
                          {row.source === 'office' ? (
                            <span className="rounded-md border border-hairline bg-surface-muted px-2 py-1 text-xs text-ink-muted">
                              Typed at the desk
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>

                <Pager
                  page={waiting.data.page}
                  totalPages={waiting.data.totalPages}
                  onGo={(next) => setWaitingPage(next)}
                />
              </>
            ) : null}
          </Section>

          {student ? (
            // Not a section of its own with the student's name and record inside it, and no step
            // number: the chosen row above already says who is standing at the counter, and every
            // request that reaches this desk was verified and approved on the screens before it. The
            // desk opens on what it still owes this paperwork.
            <div className="flex flex-col gap-3 rounded-xl border border-hairline bg-surface p-4 shadow-sm">
              {applications.isError ? (
                <ErrorPanel error={applications.error} context="the student's applications" />
              ) : null}

              {cards.isError ? <ErrorPanel error={cards.error} context="the cards" /> : null}

              {preparation?.kind === 'card' ? (
                <div className="flex flex-col gap-2">
                  {items.length > 1 ? (
                    <ul className="flex flex-col gap-2">
                      {items.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            aria-pressed={record?.id === item.id}
                            onClick={() => {
                              setCardId(item.id);
                              setFramingDraft({});
                              setBackDraft({});
                              setPhase('idle');
                              setStall(null);
                            }}
                            className={`flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-left transition-colors ${
                              record?.id === item.id
                                ? 'border-brand-500 bg-brand-50'
                                : 'border-hairline bg-surface hover:bg-brand-50/60'
                            }`}
                          >
                            <span className="flex flex-col">
                              <span className="text-sm font-semibold text-ink">
                                {item.idNumber}
                              </span>
                              <span className="text-xs text-ink-muted">
                                {formatStatusLabel(item.issueType)} · {item.applicationNumber}
                              </span>
                            </span>
                            <StatusBadge
                              tone={idRecordTone(item.status)}
                              label={formatStatusLabel(item.status)}
                              srPrefix="Card"
                            />
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  {record ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge
                          tone={idRecordTone(record.status)}
                          label={formatStatusLabel(record.status)}
                          srPrefix="Card"
                        />
                        <StatusBadge
                          tone={applicationTone(record.applicationStatus)}
                          label={formatStatusLabel(record.applicationStatus)}
                          srPrefix="Application"
                        />
                        <span className="text-xs text-ink-muted">
                          {record.idNumber} · {formatStatusLabel(record.issueType)} ·{' '}
                          {record.applicationNumber}
                        </span>
                      </div>

                      <p className="text-sm text-ink">{cardSituation(record)}</p>

                      <p className="text-xs text-ink-muted">
                        <span className="font-medium">Source: {record.applicationNumber}.</span>{' '}
                        Every card is cut from an application its student submitted and the office
                        approved. {record.fullName}
                        &rsquo;s is that application. Whether this card was cut from the ID Requests
                        queue or prepared here at the desk changes where the button was pressed, not
                        where the card came from.
                      </p>

                      {items.length === 1 ? (
                        <p className="text-xs text-ink-muted">
                          This is the only card on the student&rsquo;s record, so it is the one
                          being prepared.
                        </p>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}

              {preparation?.kind === 'issue' ? (
                <div className="flex flex-col gap-2 rounded-lg border border-brand-200 bg-brand-50/40 p-3">
                  <p className="text-sm text-ink">
                    {student.accountStatus === 'verified'
                      ? 'This student has an approved ID application and no card yet.'
                      : 'An approved application exists, but the account still has to be verified before a card can be cut.'}{' '}
                    <span className="font-medium">
                      {preparation.application.applicationNumber} ·{' '}
                      {formatStatusLabel(preparation.application.status)}
                    </span>
                  </p>

                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      disabled={
                        issue.isPending ||
                        preparation.application.status !== 'approved' ||
                        student.accountStatus !== 'verified'
                      }
                      onClick={() => pressPrepare(preparation.application.id)}
                      className="rounded-md border border-brand-600 bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-muted disabled:text-ink-muted"
                    >
                      {issue.isPending ? 'Cutting the card…' : 'Prepare the ID'}
                    </button>
                    <p className="max-w-md text-xs text-ink-muted">
                      The office&rsquo;s own issuance call: it cuts one card from this application,
                      which then waits for a print. It verifies nothing, releases nothing, and
                      pressing it twice gives the same card.
                    </p>
                  </div>

                  {issue.isError ? <ErrorPanel error={issue.error} context="the card" /> : null}
                </div>
              ) : null}

              {preparation?.kind === 'blocked' ? (
                <div className="flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3">
                  <p className="text-sm font-semibold text-ink">
                    No card can be cut for {displayName(student)} yet.
                  </p>
                  <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-ink">
                    {preparation.blockers.map((blocker) => (
                      <li key={blocker}>{blocker}</li>
                    ))}
                  </ul>
                  <p className="text-xs text-ink-muted">
                    These are the rules the issuance route enforces, read here so nothing is
                    attempted that the server would refuse.{' '}
                    <Link
                      to="/admin/accounts"
                      className="text-brand-600 underline underline-offset-2"
                    >
                      Account Management
                    </Link>{' '}
                    verifies an account,{' '}
                    <Link
                      to="/admin/review"
                      className="text-brand-600 underline underline-offset-2"
                    >
                      ID applications
                    </Link>{' '}
                    decides an application, and{' '}
                    <Link
                      to="/admin/for-release"
                      className="text-brand-600 underline underline-offset-2"
                    >
                      ID for release
                    </Link>{' '}
                    holds every card the office has cut and not yet handed over.
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}

          {student && application ? (
            <Section step={1} title="Photograph and signature">
              {/* Both pictures are shown, neither is chosen here: `picker={false}` on the owner's ruling
              of 2026-11-23, which keeps filing a photograph or a signature on the screens that take
              paperwork and leaves this one the zoom and the drag it already has. */}
              <div className="grid gap-4 sm:grid-cols-2">
                <PhotoCropper
                  applicationId={application.id}
                  officeStudentId={student.id}
                  document={application.documents.photo}
                  aspect={PORTRAIT_CROP_ASPECT}
                  picker={false}
                />
                <DocumentUpload
                  applicationId={application.id}
                  officeStudentId={student.id}
                  kind="signature"
                  document={application.documents.signature}
                  picker={false}
                />
              </div>

              {photo.state === 'error' || signature.state === 'error' ? (
                <p
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-danger"
                >
                  One of the stored pictures could not be read. The card stays unprintable until it
                  can be, or until it is replaced above.
                </p>
              ) : null}
            </Section>
          ) : null}

          {student || !standingQuery.isPending ? (
            <Section step={2} title="Typed at the desk">
              {student ? (
                <>
                  <label className="flex flex-col gap-1 text-sm text-ink" htmlFor="desk-lrn">
                    LRN No.
                    <input
                      id="desk-lrn"
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      value={desk.lrn}
                      onChange={(event) => setDesk({ lrn: event.target.value })}
                      placeholder="107949150106"
                      aria-invalid={lrnLooksWrong}
                      className="w-44 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm tabular-nums"
                    />
                  </label>

                  {lrnLooksWrong ? (
                    <p role="alert" className="text-xs text-danger">
                      {LRN_MESSAGE}
                    </p>
                  ) : null}

                  {/* The number is saved outside the lifecycle that closes a drag and a signature,
                  because the card that needs it most is the one that already left the office. No row,
                  nowhere to save it: a request not yet cut prints from the box and leaves nothing. */}
                  {record ? (
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        onClick={pressSaveLrn}
                        disabled={!lrnDirty || saveLrn.isPending}
                        className="rounded-md border border-brand-600 bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-muted disabled:text-ink-muted"
                      >
                        {saveLrn.isPending
                          ? 'Saving the number…'
                          : lrnDirty
                            ? 'Save the number'
                            : 'Nothing to save'}
                      </button>

                      {lrnDirty ? (
                        <p className="max-w-md text-xs text-ink-muted">
                          The card on screen is not the number this record holds yet.
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {saveLrn.isError && record ? (
                    <ErrorPanel
                      error={saveLrn.error}
                      context={`the number on ${record.idNumber}`}
                    />
                  ) : null}
                </>
              ) : (
                <p className="text-sm text-ink-muted">
                  Choose a request above to add the Learner Reference Number and the back of their
                  card to this panel. What is here now belongs to the school, and every card prints
                  it.
                </p>
              )}

              {frameable && card && record ? (
                <CardBackEditor
                  principalName={backDraft.principalName ?? card.principalName}
                  ink={card.principalSignature ?? []}
                  hasStoredInk={record.cardBack.principalSignature !== null}
                  cardNumber={record.idNumber}
                  dirty={backDirty}
                  pending={saveCardBack.isPending}
                  error={saveCardBack.isError ? saveCardBack.error : null}
                  onNameChange={setBackName}
                  onInkChange={setBackInk}
                  onSave={pressSaveCardBack}
                />
              ) : null}

              {/* Read before it is offered: a pad that mounted on an empty record and was then left
              showing empty while the school's ink arrived underneath it would be a pad that invites
              the office to sign the Principal again to put back what it never lost. */}
              {!standingQuery.isPending ? (
                <StandingBackEditor
                  desk={standingDesk}
                  hasOicInk={standingStored.oicSignature !== null}
                  dirty={standingDirty}
                  pending={saveStandingBack.isPending}
                  error={standingError}
                  onOicInkChange={(ink) => setStandingInk('oicSignature', ink)}
                  onOicCellsChange={setStandingOicCells}
                  onCellChange={setStandingCell}
                  onSave={pressSaveStandingBack}
                />
              ) : null}
            </Section>
          ) : null}

          {record && card ? (
            <Section step={3} title="Print">
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm font-semibold text-ink">What to put on paper</legend>
                {PRINT_TARGETS.map((option) => (
                  <label key={option.value} className="flex items-start gap-2 text-sm text-ink">
                    <input
                      type="radio"
                      name="print-target"
                      value={option.value}
                      checked={target === option.value}
                      onChange={() => setTarget(option.value)}
                      className="mt-0.5"
                    />
                    <span>
                      <span className="font-medium">{option.label}</span>
                      <span className="block text-xs text-ink-muted">{option.hint}</span>
                    </span>
                  </label>
                ))}
              </fieldset>

              <p className="text-xs text-ink-muted">
                {chosen?.hint} The sheet is {CARD_WIDTH_MM}mm wide and {CARD_HEIGHT_MM}mm tall - set
                the printer to 100% scale, not fit-to-page, and to card stock, or the card comes off
                the wrong size.
              </p>

              {!printable ? (
                <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-warning">
                  {gate.reason ?? incompleteCardNotice(missing)}
                </p>
              ) : null}

              {stall === 'images' ? (
                <p
                  role="alert"
                  className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-warning"
                >
                  The pictures on the card had not finished loading, so nothing was sent to the
                  printer. Try again in a moment; if it happens twice, reload the page.
                </p>
              ) : null}

              {stall === 'no-dialogue' ? (
                <p
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-danger"
                >
                  This browser has no print dialogue to open, so nothing was sent to the printer.
                  Print from a desktop browser.
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => void pressPrint()}
                  disabled={!printable || phase === 'preparing'}
                  className="rounded-md border border-brand-600 bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-muted disabled:text-ink-muted"
                >
                  {phase === 'preparing'
                    ? 'Preparing the sheet…'
                    : `${gate.label} · ${target === 'both' ? 'both sides' : `${target} only`}`}
                </button>

                <p className="max-w-md text-xs text-ink-muted">
                  Opening the dialogue prints nothing on its own and changes no record. The
                  card&rsquo;s print log gains a line only when the attempt is reported after the
                  dialogue closes.
                </p>
              </div>

              {phase === 'outcome' ? (
                <OutcomePanel
                  record={record}
                  target={target}
                  pending={print.isPending}
                  error={print.isError ? print.error : null}
                  onCancel={() => {
                    setPhase('idle');
                    print.reset();
                  }}
                  onSubmit={submitOutcome}
                />
              ) : null}
            </Section>
          ) : null}
        </div>
      </div>

      {card ? <PrintSheet card={card} target={target} sheetRef={sheetRef} /> : null}
    </div>
  );
}

/**
 * The picture the pointer is on, walking up from wherever it landed.
 *
 * `closest` rather than `event.target` alone: the desk aims at a face and hits the pixel of
 * whatever is drawn on top of it - the caption inside the strip, a border, a rounding artefact -
 * and the box they meant is the nearest one the card actually frames. `null` says they were not on a
 * picture at all, which is the drag that must not start.
 */
function pictureUnder(node: EventTarget | null): HTMLElement | null {
  const origin = node instanceof Element ? node : null;
  return origin?.closest<HTMLElement>('[data-card-picture]') ?? null;
}

/**
 * Why the picture is not moving, when the desk drags it and nothing happens.
 *
 * A photograph that fills its slot at 1&times; has no slack at all: the card has nothing extra to
 * show in any direction, so the pan is clamped to zero and the drag looks broken rather than
 * refused. Saying so beside the slider is the difference between a desk that zooms in and a desk
 * that gives up on the control.
 */
function framingHint(card: CardFaceData, box: FramingBox): string | null {
  if (panLimit(framingInEffect(card, box).zoom, box) > 0) return null;
  return 'Zoomed out to the size the student framed it, there is nowhere left to move. Zoom in to reposition it.';
}

/**
 * The account question, stated once.
 *
 * A roster row with no login is not an unverified account and must not be drawn as one: the card
 * rules treat `null` and `pending` as different problems, and a badge that said &quot;pending&quot;
 * over a student who never registered would send the office to the wrong desk.
 *
 * Verified has no badge because the name beside it carries the check mark; this column is only for
 * the states that need a word explaining what is missing.
 */
function AccountState({ item }: { readonly item: DeskStudent }): ReactNode {
  if (!item.accountStatus) {
    return (
      <span className="rounded-md border border-hairline bg-surface-muted px-2 py-1 text-xs text-ink-muted">
        No Student Account
      </span>
    );
  }

  if (isVerifiedAccount(item.accountStatus)) return null;

  return (
    <StatusBadge
      tone={accountTone(item.accountStatus)}
      label={formatStatusLabel(item.accountStatus)}
      srPrefix="Account"
    />
  );
}

function Section({
  step,
  title,
  children,
}: {
  /** Which number the desk is on. Absent for the panel that is the school's rather than a card's. */
  readonly step?: number;
  readonly title: string;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <section className="rounded-xl border border-hairline bg-surface p-4 shadow-sm">
      <h2 className="flex items-center gap-2 text-base font-semibold text-ink">
        {step === undefined ? null : (
          <span className="grid size-6 place-items-center rounded-full bg-brand-50 text-xs font-bold text-brand-700">
            {step}
          </span>
        )}
        {title}
      </h2>
      <div className="mt-3 flex flex-col gap-3">{children}</div>
    </section>
  );
}

function Pager({
  page,
  totalPages,
  onGo,
}: {
  readonly page: number;
  readonly totalPages: number;
  readonly onGo: (next: number) => void;
}): ReactNode {
  if (totalPages <= 1) return null;

  return (
    <div className="flex items-center gap-2 text-sm text-ink-muted">
      <button
        type="button"
        disabled={page <= 1}
        onClick={() => onGo(page - 1)}
        className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink transition-colors hover:bg-brand-50 disabled:opacity-50"
      >
        Previous
      </button>
      <span>
        Page {page} of {totalPages}
      </span>
      <button
        type="button"
        disabled={page >= totalPages}
        onClick={() => onGo(page + 1)}
        className="rounded-md border border-hairline bg-surface px-3 py-1.5 font-medium text-ink transition-colors hover:bg-brand-50 disabled:opacity-50"
      >
        Next
      </button>
    </div>
  );
}

const OUTCOME_LABELS: Record<PrintTarget, string> = {
  both: 'both faces',
  front: 'the front',
  back: 'the back',
};

/**
 * What came out of the machine, asked after the dialogue rather than before it.
 *
 * A browser cannot report whether a sheet of plastic actually left the tray, so the operator does -
 * and the answer is recorded as a print event through the queue's own route, with the server counting
 * the attempt and deciding whether the card has now been printed. Nothing here
 * can move a card past `printed`: readiness, release and the loss report are other decisions, on the
 * shelf and the register, and a print that succeeded is not a card that was collected.
 */
function OutcomePanel({
  record,
  target,
  pending,
  error,
  onCancel,
  onSubmit,
}: {
  readonly record: WireIdRecordQueueItem;
  readonly target: PrintTarget;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onCancel: () => void;
  readonly onSubmit: (form: PrintForm) => void;
}): ReactNode {
  const [form, setForm] = useState<PrintForm>(EMPTY_PRINT_FORM);
  const [attempted, setAttempted] = useState(false);
  const errors = validatePrint(form);

  function press(): void {
    if (!canSubmitPrint(form)) {
      setAttempted(true);
      return;
    }
    onSubmit(form);
  }

  return (
    <div className="rounded-md border border-hairline bg-brand-50/40 p-3">
      <p className="text-sm text-ink">
        <span className="font-semibold">Did {OUTCOME_LABELS[target]} print?</span> Report the pass
        for {record.fullName} ({record.idNumber}) so the card&rsquo;s print log says it happened.
      </p>

      <div className="mt-2 flex flex-col gap-2">
        <label className="text-sm text-ink" htmlFor="outcome-result">
          Result
          <select
            id="outcome-result"
            value={form.result}
            onChange={(event) =>
              setForm((current) => ({ ...current, result: event.target.value as PrintEventResult }))
            }
            className="mt-1 block rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          >
            {PRINT_EVENT_RESULTS.map((result) => (
              <option key={result} value={result}>
                {PRINT_RESULT_LABELS[result]}
              </option>
            ))}
          </select>
        </label>

        <label className="text-sm text-ink" htmlFor="outcome-note">
          Note {form.result === 'printed_failed' ? '(required for a failure)' : '(optional)'}
          <textarea
            id="outcome-note"
            value={form.note}
            rows={2}
            maxLength={MAX_DECISION_REASON_CHARACTERS}
            onChange={(event) => setForm((current) => ({ ...current, note: event.target.value }))}
            className="mt-1 block w-full max-w-lg rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>

        {attempted && errors.note ? (
          <p role="alert" className="text-xs text-danger">
            {errors.note}
          </p>
        ) : null}
      </div>

      {error ? (
        <div className="mt-2">
          <ErrorPanel error={error} context="the print attempt" />
        </div>
      ) : null}

      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={press}
          className="rounded-md border border-brand-600 bg-brand-600 px-3 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
        >
          {pending ? 'Recording…' : 'Record attempt'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
        >
          Do not record it
        </button>
      </div>

      <p className="mt-2 text-xs text-ink-muted">
        Closing without recording leaves the card exactly where it is - no attempt in its log, and
        no status changed.
      </p>
    </div>
  );
}
