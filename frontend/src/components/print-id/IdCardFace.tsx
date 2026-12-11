import type { CSSProperties, ReactNode } from 'react';

import {
  cardFramingTransform,
  OIC_SIGNABLE_COLUMNS,
  sameOicCell,
  type CardFraming,
  type OicSignableColumn,
  type PrincipalSignature,
} from '@rh-sti/shared';

import cardBackgroundUrl from '../../assets/rh-sti-card-background.png';
import schoolSealUrl from '../../assets/rh-sti-seal.png';
import { signaturePathData, signatureViewBox } from '../../features/print-id/card-back-desk';
import {
  BACK_GAP_MM,
  BACK_PADDING_MM,
  BACK_SLOTS_MM,
  BACK_STAMP_COLUMNS_MM,
  BACK_STAMP_INSET_MM,
  BACK_TOP_INSET_MM,
  CARD_BACK,
  CARD_BREAK_CLASS,
  CARD_FACE_CLASS,
  type CardFaceData,
  CARD_HEIGHT_MM,
  CARD_SCHOOL,
  CARD_WIDTH_MM,
  FRONT_GAP_MM,
  FRONT_PADDING_MM,
  FRONT_ROW_GAP_MM,
  FRONT_SLOTS_MM,
  OIC_SIGNATURE_INK_MM,
  OIC_SIGNATURE_PEN_UNITS,
  PHOTO_HEIGHT_MM,
  PHOTO_WIDTH_MM,
  type PrintFace,
  PRINCIPAL_SIGNATURE_INK_MM,
  PRINCIPAL_SIGNATURE_PEN_MM,
  QR_BOX_MM,
  QR_QUIET_ZONE_MM,
  QR_SYMBOL_MM,
  SCHOOL_BAND_GROUND,
  SCHOOL_BAND_INK,
  SIGNATURE_BLEND,
  SIGNATURE_BOX_MM,
  SIGNATURE_GROUND,
  SIGNATURE_INK_MM,
} from '../../features/print-id/print-layout';
import { qrPathData, studentNumberMatrix } from '../../features/print-id/student-qr';

/**
 * One side of the card, drawn at the size the card is cut.
 *
 * These are ID-card layouts rather than information panels: the geometry is in millimetres and
 * points, not in Tailwind's rem spacing, because the same markup has to survive being laid out on
 * a 54mm x 85.6mm page and come off the printer the same size. The colour tokens are the
 * institution's, read straight from the theme variables so the card cannot drift away from the rest
 * of the system's palette.
 *
 * The preview and the print sheet render this one component with the same props, which is the only
 * way the guarantee "what you looked at is what printed" is worth making.
 *
 * The front is the school's own design turned upright, and every band takes its height from
 * `FRONT_SLOTS_MM` rather than from how much room its text happens to want. That is what makes the
 * budget checkable: the sum of the bands is arithmetic in `print-layout.ts`, and a band that is
 * given too little clips its own text inside itself instead of pushing the signature and the QR
 * square off the bottom of the card.
 */

/** One band of the front, exactly as tall as the budget allotted it. */
function Band({
  slot,
  style,
  children,
}: {
  readonly slot: keyof typeof FRONT_SLOTS_MM;
  readonly style?: CSSProperties;
  readonly children?: ReactNode;
}): ReactNode {
  const height = `${FRONT_SLOTS_MM[slot]}mm`;

  return (
    <div
      data-card-slot={slot}
      style={{ flex: `0 0 ${height}`, height, minHeight: 0, overflow: 'hidden', ...style }}
    >
      {children}
    </div>
  );
}

/**
 * One band of the back, under the same rule as the front's.
 *
 * Two components rather than one that takes a table of slots, because the front is the design the
 * office signed off and this file must not have to be re-read to know which face a number belongs
 * to. The rule they share is the one that matters: a band takes its height from the budget and clips
 * what does not fit, instead of pushing the signatory off the bottom of the card.
 */
function BackBand({
  slot,
  style,
  children,
}: {
  readonly slot: keyof typeof BACK_SLOTS_MM;
  readonly style?: CSSProperties;
  readonly children?: ReactNode;
}): ReactNode {
  const height = `${BACK_SLOTS_MM[slot]}mm`;

  return (
    <div
      data-card-slot={slot}
      style={{ flex: `0 0 ${height}`, height, minHeight: 0, overflow: 'hidden', ...style }}
    >
      {children}
    </div>
  );
}

const FACE: CSSProperties = {
  position: 'relative',
  isolation: 'isolate',
  width: `${CARD_WIDTH_MM}mm`,
  height: `${CARD_HEIGHT_MM}mm`,
  boxSizing: 'border-box',
  overflow: 'hidden',
  display: 'flex',
  flexDirection: 'column',
  background: 'var(--color-surface)',
  color: 'var(--color-ink)',
  fontFamily: 'Arial, Helvetica, sans-serif',
};

/**
 * The school's artwork, printed edge to edge behind the front.
 *
 * `cover` rather than `fill`: the art arrives 979 x 1607 (0.609 wide-per-tall) and the card is
 * 54 x 85.6 (0.631), so filling the box would stretch it by three and a half percent to make the
 * lines straight. Covering it instead crops 1.52 mm off the top and the bottom of a design whose
 * subject is the middle, which is the lesser of the two lies.
 *
 * It is an `<img>` and not a CSS background because the print gate waits on the sheet's images:
 * the stylesheet's `background-image` would be asked to print while it was still arriving, and a
 * card that came off blank would only be found out on plastic. `FACE`'s own white surface is what
 * prints if it never does.
 *
 * The isolation on the face and the layer number on the column are what keep the order fixed:
 * art behind, text in front, on screen and on the printer alike.
 */
const CARD_BACKGROUND: CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  objectFit: 'cover',
  objectPosition: 'center',
  display: 'block',
  zIndex: 0,
};

/** The front's column: the padding is the card's own edge margin, charged to the budget. */
const FRONT_COLUMN: CSSProperties = {
  position: 'relative',
  zIndex: 1,
  flex: '1 1 auto',
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: `${FRONT_GAP_MM}mm`,
  padding: `${FRONT_PADDING_MM}mm`,
};

/**
 * The back's column, at the front's padding and the front's gap.
 *
 * No artwork runs behind it: the school's background is a front design, and the reference back is
 * plain paper with printed rules. The two faces still cut and bleed alike because the margin between
 * the last band and the bottom edge is the same number on both.
 *
 * The top is the one side that is not: the seven bands spend 76.5 mm of the 80.2 mm they are given,
 * and the 3.7 mm left over sat entirely under the Principal while the first heading printed at the
 * front's padding. {@link BACK_TOP_INSET_MM} spends one line of that air above the block instead.
 */
const BACK_COLUMN: CSSProperties = {
  flex: '1 1 auto',
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: `${BACK_GAP_MM}mm`,
  padding: `${BACK_PADDING_MM}mm`,
  paddingTop: `${BACK_PADDING_MM + BACK_TOP_INSET_MM}mm`,
};

const CAPTION: CSSProperties = {
  fontSize: '4.5pt',
  letterSpacing: '0.14em',
  textTransform: 'uppercase',
  color: 'var(--color-ink-muted)',
  margin: 0,
};

/** The captioned box a stored picture sits in: a hairline frame on a tinted ground. */
const IMAGE_BOX: CSSProperties = {
  border: '0.3mm solid var(--color-hairline)',
  background: 'var(--color-surface-muted)',
  display: 'grid',
  placeItems: 'center',
  overflow: 'hidden',
  boxSizing: 'border-box',
};

/**
 * Where the desk placed a picture, as the style that moves it.
 *
 * The transform goes on the `<img>` rather than on a wrapper around it, because the pan is stored in
 * fractions of *the element's own box* and each of these two images is the box the desk framed: the
 * full photo slot, and the ink inside the front's strip. A wrapper sized to the surrounding strip
 * instead would make the same numbers mean a different distance at each site, which is precisely the
 * disagreement between preview and print this component exists to prevent.
 *
 * The back frames nothing. Its one signature is the Principal's, made in ink on the finished card,
 * and the desk's pointer only ever lands on a picture the row stores a framing for.
 *
 * The shift precedes the scale, exactly as the shared model writes them, so a drag means the same
 * distance at every point on the slider; the origin is the centre, which is what the clamp's slack
 * is measured from. An unframed card gets the identity transform, and prints as it always did.
 */
function framingStyle(framing: CardFraming): CSSProperties {
  return { transform: cardFramingTransform(framing), transformOrigin: 'center' };
}

/** A printed box for a value the desk reads back: framed, so it is not mistaken for prose. */
const NUMBER_BOX: CSSProperties = {
  height: '100%',
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '1.6mm',
  border: '0.3mm solid var(--color-brand-500)',
  borderRadius: '1mm',
  background: 'var(--color-surface-muted)',
};

/**
 * The white the code is printed on.
 *
 * The school's artwork runs under this corner, and a decoder finds a symbol by its edges rather than
 * by its colours: black modules laid straight onto a busy background are a code that fails at the
 * gate, with nothing on the card to say why. The panel gives the square an edge of its own, and
 * `#ffffff` is written rather than a theme token for the same reason the modules are `#000000` - this
 * is the one pair of colours on the card a machine reads, and it has to be the extreme pair.
 */
const QR_PANEL: CSSProperties = {
  width: `${QR_BOX_MM}mm`,
  height: `${QR_BOX_MM}mm`,
  boxSizing: 'border-box',
  padding: `${QR_QUIET_ZONE_MM}mm`,
  background: '#ffffff',
  display: 'grid',
  placeItems: 'center',
  flex: '0 0 auto',
};

function Placeholder({ label }: { label: string }): ReactNode {
  return (
    <p
      style={{
        margin: 0,
        padding: '1mm',
        textAlign: 'center',
        fontSize: '5pt',
        lineHeight: 1.3,
        color: 'var(--color-warning)',
      }}
    >
      {label}
    </p>
  );
}

/** One `Label: value` line of the programme block, blank when the record has nothing to print. */
function DetailLine({
  label,
  value,
  bold = false,
}: {
  label: string;
  value: string | null;
  bold?: boolean;
}): ReactNode {
  return (
    <p
      style={{
        margin: 0,
        fontSize: '6.8pt',
        lineHeight: 1.2,
        overflowWrap: 'anywhere',
        whiteSpace: 'nowrap',
        textOverflow: 'ellipsis',
        overflow: 'hidden',
      }}
    >
      <span style={{ color: 'var(--color-ink-muted)' }}>{label}: </span>
      <span style={bold ? { fontWeight: 700 } : undefined}>{value ?? ''}</span>
    </p>
  );
}

export function IdCardFace({
  face,
  card,
  breakAfter = false,
}: {
  readonly face: PrintFace;
  readonly card: CardFaceData;
  readonly breakAfter?: boolean;
}): ReactNode {
  const classes = [CARD_FACE_CLASS, breakAfter ? CARD_BREAK_CLASS : ''].filter(Boolean).join(' ');

  return (
    <div className={classes} data-card-face={face} style={FACE}>
      {face === 'front' ? (
        <>
          <img src={cardBackgroundUrl} alt="" style={CARD_BACKGROUND} />
          <CardFront card={card} />
        </>
      ) : (
        <CardBack card={card} />
      )}
    </div>
  );
}

function CardFront({ card }: { card: CardFaceData }): ReactNode {
  // One encode per render, read by both the symbol and its caption: the number in the code has to be
  // the number under it, and two calls could only disagree.
  const qr = studentNumberMatrix(card.studentNumber);

  return (
    <div style={FRONT_COLUMN}>
      <Band slot="school" style={SCHOOL_BAND}>
        <SchoolSeal />
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3mm', minWidth: 0 }}>
          <p
            style={{
              margin: 0,
              fontSize: '6.2pt',
              fontWeight: 700,
              lineHeight: 1.15,
              letterSpacing: '0.02em',
            }}
          >
            {CARD_SCHOOL.name} ({CARD_SCHOOL.abbreviation})
          </p>
          <p style={{ margin: 0, fontSize: '5.2pt', lineHeight: 1.2, opacity: 0.95 }}>
            {CARD_SCHOOL.idNumberLabel} {CARD_SCHOOL.idNumber}
          </p>
          <p style={{ margin: 0, fontSize: '4.6pt', lineHeight: 1.2, opacity: 0.9 }}>
            {CARD_SCHOOL.address}
          </p>
        </div>
      </Band>

      <Band slot="motto" style={MOTTO_BAND}>
        <p style={{ margin: 0, fontSize: '6.6pt', fontStyle: 'italic', lineHeight: 1.4 }}>
          &ldquo;{CARD_SCHOOL.motto}&rdquo;
        </p>
      </Band>

      <Band slot="photo" style={{ display: 'flex', justifyContent: 'center' }}>
        <div
          style={{
            ...IMAGE_BOX,
            border: `0.25mm solid ${SCHOOL_BAND_INK}`,
            width: `${PHOTO_WIDTH_MM}mm`,
            height: `${PHOTO_HEIGHT_MM}mm`,
          }}
        >
          {card.photoUrl ? (
            <img
              src={card.photoUrl}
              alt=""
              data-card-picture="photo"
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                display: 'block',
                ...framingStyle(card.photoFraming),
              }}
            />
          ) : (
            <Placeholder label="Photograph missing" />
          )}
        </div>
      </Band>

      <Band slot="lrn">
        <div style={NUMBER_BOX}>
          <span style={BOX_CAPTION}>LRN No.</span>
          <span style={BOX_VALUE}>{card.lrn.trim().length > 0 ? card.lrn : ''}</span>
        </div>
      </Band>

      <Band slot="name" style={{ display: 'flex', alignItems: 'center' }}>
        <p
          style={{
            margin: 0,
            width: '100%',
            textAlign: 'center',
            fontSize: '9.5pt',
            fontWeight: 700,
            lineHeight: 1.15,
            textTransform: 'uppercase',
            overflowWrap: 'anywhere',
          }}
        >
          {card.fullName}
        </p>
      </Band>

      {/* The five lines the desk asked to sit under the name, and to read the way the name does -
          centred across the card. The student's own number leads them, bold at the size of the lines
          under it, and the four programme answers follow in the order the form asks them. The address
          left the front for its back, so this is the last of the student's own details the front
          prints. */}
      <Band
        slot="programme"
        style={{ display: 'flex', flexDirection: 'column', textAlign: 'center' }}
      >
        <DetailLine label="Student No." value={card.studentNumber} bold />
        <DetailLine label="Grade" value={card.grade} />
        <DetailLine label="Section" value={card.section} />
        <DetailLine label="Tracks" value={card.track} />
        <DetailLine label="Cluster" value={card.cluster} />
      </Band>

      {/* The front's last band is a row of two. The signature keeps the left two thirds, and the
          corner beside it holds the student number again - this time for a machine, so that what a
          gate reads is what a person reads, straight under the number printed in text. A code has to
          be square to scan, which is why it takes the whole height of the band rather than the strip
          it shares it with. */}
      <Band
        slot="signature"
        style={{ display: 'flex', alignItems: 'flex-end', gap: `${FRONT_ROW_GAP_MM}mm` }}
      >
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <p style={CAPTION}>Student Signature</p>
          <div
            style={{
              ...IMAGE_BOX,
              background: SIGNATURE_GROUND,
              width: `${SIGNATURE_BOX_MM.width}mm`,
              height: `${SIGNATURE_BOX_MM.height}mm`,
              marginTop: '0.4mm',
            }}
          >
            {card.signatureUrl ? (
              // The ink, not the strip. The pad exports the strokes cropped to their own bounds, so a
              // picture as large as its frame prints touching the border on all four sides.
              <img
                src={card.signatureUrl}
                alt=""
                data-card-picture="signature"
                style={{
                  width: `${SIGNATURE_INK_MM.width}mm`,
                  height: `${SIGNATURE_INK_MM.height}mm`,
                  objectFit: 'contain',
                  mixBlendMode: SIGNATURE_BLEND,
                  display: 'block',
                  ...framingStyle(card.signatureFraming),
                }}
              />
            ) : (
              <Placeholder label="Signature missing" />
            )}
          </div>
        </div>

        {qr ? (
          <div style={QR_PANEL}>
            <svg
              data-card-qr="student-number"
              width={`${QR_SYMBOL_MM}mm`}
              height={`${QR_SYMBOL_MM}mm`}
              viewBox={`0 0 ${qr.modules} ${qr.modules}`}
              role="img"
              aria-label={`QR code of Student No. ${card.studentNumber}`}
              style={{ display: 'block' }}
            >
              {/* Black rather than the theme's ink: a scanner measures contrast, and this is the one
                  mark on the card nobody reads with their eyes. */}
              <path d={qrPathData(qr)} fill="#000000" shapeRendering="crispEdges" />
            </svg>
          </div>
        ) : (
          <div
            style={{
              width: `${QR_BOX_MM}mm`,
              height: `${QR_BOX_MM}mm`,
              flex: '0 0 auto',
              border: '0.3mm dashed var(--color-hairline)',
              display: 'grid',
              placeItems: 'center',
              boxSizing: 'border-box',
              padding: '1mm',
            }}
          >
            <span style={{ fontSize: '4pt', textAlign: 'center', color: 'var(--color-warning)' }}>
              No number to encode
            </span>
          </div>
        )}
      </Band>
    </div>
  );
}

const SCHOOL_BAND: CSSProperties = {
  background: SCHOOL_BAND_GROUND,
  color: SCHOOL_BAND_INK,
  display: 'flex',
  alignItems: 'center',
  gap: '2mm',
  padding: '0.8mm 1.2mm',
  borderRadius: '1mm',
};

const MOTTO_BAND: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'flex-end',
  textAlign: 'center',
  color: 'var(--color-brand-700)',
};

const BOX_CAPTION: CSSProperties = {
  fontSize: '4.5pt',
  letterSpacing: '0.12em',
  textTransform: 'uppercase',
  color: 'var(--color-ink-muted)',
};

const BOX_VALUE: CSSProperties = {
  fontSize: '8pt',
  fontWeight: 700,
  lineHeight: 1.1,
  fontVariantNumeric: 'tabular-nums',
  letterSpacing: '0.06em',
};

/**
 * The school's own seal, printed in the institution block.
 *
 * The institute supplied the artwork as a 979 x 1606 file with the mark floating in a transparent
 * field, so the asset in `src/assets` is that file cropped to its own bounds: an 8 mm box then prints
 * an 8 mm seal rather than a seal surrounded by the canvas it arrived on. The field stays
 * transparent, which is what lets the ring sit on the band's own colour instead of inside a white
 * square.
 *
 * It is not one of the pictures the desk frames. The seal belongs to the school, is identical on
 * every card, and carries no `data-card-picture` seam for that reason; the name it is printed beside
 * is why it needs no alternative text either.
 */
function SchoolSeal(): ReactNode {
  return (
    <img
      src={schoolSealUrl}
      alt=""
      style={{ width: '8mm', height: '8mm', flex: '0 0 auto', display: 'block' }}
    />
  );
}

/**
 * The back, band by band, as the school's own card is laid out.
 *
 * The reference is the plastic the office already issues, and the sheet that describes it: the
 * student's address and number, the emergency contact the school should ring, the warning, the two
 * school years the office stamps, and the Principal under a rule. The card number and the issue date
 * are not on it - they are the desk's records rather than the cardholder's.
 *
 * Three of those marks are the office's own decisions rather than school standing, and the desk sets
 * them: the year grid is typed, and the signatory band carries the Principal's name and their
 * signature as strokes the desk drew. Everything else on this face is the same text on every card.
 *
 * Two of the three may now come from the school's standing record instead of from this card - the grid
 * the office types once per year, and the Principal's hand once per Principal - and a fourth, the
 * Officer in Charge's signature across the Initials columns, always comes from there. `card.stampRows`
 * and `card.principalSignature` reach this component already resolved, so nothing in the markup has to
 * know which source a particular card used.
 *
 * None of it is a picture the desk frames. The ink here is vector strokes, not an upload, so neither
 * signature carries a `data-card-picture` seam and the front's framing pointer can never grab it.
 */
function CardBack({ card }: { card: CardFaceData }): ReactNode {
  return (
    <div style={BACK_COLUMN}>
      {/* The student's own two lines, in the order the reference sheet wrote them. The address is the
          one field this face cannot be blank for, and `missingCardFields` already says so at the desk
          rather than on the plastic. */}
      <BackBand slot="contact" style={BACK_TEXT}>
        <p style={BACK_HEADING}>{CARD_BACK.contactHeading}</p>
        <BackLine label="Address:" value={card.address} />
        <BackLine label="Contact No.:" value={card.contactNumber} />
      </BackBand>

      {/* Whom to ring if the student cannot be reached, read from the account rather than from the
          copy the application wrote down: the number on the card should be the one that still works. */}
      <BackBand slot="emergency" style={BACK_HEADING_BAND}>
        <p style={BACK_HEADING}>{CARD_BACK.emergencyHeading}</p>
      </BackBand>

      <BackBand slot="emergencyContact" style={BACK_TEXT}>
        <BackLine label="Contact Person:" value={card.emergencyName} />
        <BackLine label="Contact No.:" value={card.emergencyNumber} />
      </BackBand>

      <BackBand slot="important" style={BACK_HEADING_BAND}>
        <p style={IMPORTANT_HEADING}>{CARD_BACK.importantHeading}</p>
      </BackBand>

      <BackBand slot="notice" style={BACK_NOTICE}>
        <p style={NOTICE_PARAGRAPH}>{CARD_BACK.notice}</p>
        <p style={NOTICE_PARAGRAPH}>{CARD_BACK.validity}</p>
      </BackBand>

      {/* The grid the office stamps twice in the card's life. The rows are the two years, not the
          student's grade, and the two right-hand columns take a pair of initials the desk typed -
          which is the part of this face that changes after the card is printed, and the reason a row
          is keyed by its place rather than by its text.
          One of those same boxes is also the Officer in Charge's, which is why their ink is a cell of
          this table and not a layer laid over it: the office chose the box, and a signature that
          prints beside the rule it was placed inside of is a signature in the wrong box. */}
      <BackBand slot="year" style={STAMP_BAND}>
        <table style={STAMP_TABLE}>
          <thead>
            <tr>
              <th style={{ ...STAMP_CELL, ...STAMP_HEAD, width: `${STAMP_YEAR_MM}mm` }}>
                {CARD_BACK.schoolYearHeading}
              </th>
              <th style={{ ...STAMP_CELL, ...STAMP_HEAD, width: `${STAMP_INITIALS_MM}mm` }}>
                {CARD_BACK.initialsHeading}
              </th>
              <th style={{ ...STAMP_CELL, ...STAMP_HEAD, width: `${STAMP_INITIALS_MM}mm` }}>
                {CARD_BACK.initialsHeading}
              </th>
            </tr>
          </thead>
          <tbody>
            {card.stampRows.map((row, index) => (
              <tr key={index}>
                <td style={{ ...STAMP_CELL, width: `${STAMP_YEAR_MM}mm` }}>{row.schoolYear}</td>
                {OIC_SIGNABLE_COLUMNS.map((column) => {
                  const ink = card.oicSignature;
                  const signed = ink !== null && isChosenOicCell(card, index, column);

                  return (
                    <td
                      key={column}
                      data-card-oic-cell={signed ? 'true' : undefined}
                      style={{
                        ...STAMP_CELL,
                        ...(signed ? SIGNED_STAMP_CELL : null),
                        width: `${STAMP_INITIALS_MM}mm`,
                      }}
                    >
                      {signed ? <OicSignatureInk strokes={ink} /> : row[column]}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </BackBand>

      {/* The white above the rule is where the Principal's signature sits. It used to be left for ink
          on the finished plastic; the desk now draws it, stroke by stroke, and the same vector data
          prints here and previews on the screen. */}
      <BackBand slot="signatory" style={SIGNATORY_BAND}>
        <div style={SIGNATORY_INK_AREA}>
          {card.principalSignature ? (
            <PrincipalSignatureInk strokes={card.principalSignature} />
          ) : null}
        </div>
        <p style={SIGNATORY_NAME}>{card.principalName}</p>
        <div style={SIGNATORY_RULE} />
        <p style={SIGNATORY_TITLE}>{CARD_BACK.signatoryTitle}</p>
      </BackBand>
    </div>
  );
}

/**
 * The Principal's ink, drawn from the strokes the desk made.
 *
 * The pad stores each point as a fraction of itself, and `signaturePathData` measures those fractions
 * into millimetres - so the box below is the same 30 x 5.5 mm the point data was measured against, and
 * the `viewBox` carries those millimetres as its user units. Width and box agree, which is why the pen
 * is stated in *millimetres* here rather than as a number that a resize would quietly rescale.
 *
 * A stroke of ink has no background to knock out, so this needs none of the front's blending: the
 * uploaded student signature sits on a white card export and is multiplied away, while a path is
 * already only the mark.
 */
function PrincipalSignatureInk({ strokes }: { strokes: PrincipalSignature }): ReactNode {
  return (
    <svg
      data-card-ink="principal"
      width={`${PRINCIPAL_SIGNATURE_INK_MM.width}mm`}
      height={`${PRINCIPAL_SIGNATURE_INK_MM.height}mm`}
      viewBox={signatureViewBox()}
      role="img"
      aria-label="Signature of the Principal"
      style={{ display: 'block', overflow: 'visible' }}
    >
      <InkPath strokes={strokes} />
    </svg>
  );
}

/**
 * The Officer in Charge's ink, inside one Initials cell.
 *
 * The same stored points as the Principal's and a smaller box, which is the whole difference between
 * the two: the ink is measured into the 30 x 5.5 mm pad it was drawn on, and the `<svg>` shrinks that
 * to the cell. A shrink takes the stroke width with it, so the pen here is stated in the viewBox's own
 * units at the size that survives the scale - the same width of biro the Principal leaves,
 * in a box a fifth the width. `inline-block` rather than `block` so the cell's own
 * `vertical-align: middle` centres it, and no fourth number says where in the row the office signed.
 *
 * A flourish still runs past the box (`overflow: visible`), because a signature clipped by a rule reads
 * as a misprint; the cell it belongs to is unambiguous, and that is what choosing a box was for.
 */
function OicSignatureInk({ strokes }: { strokes: PrincipalSignature }): ReactNode {
  return (
    <svg
      data-card-ink="oic"
      width={`${OIC_SIGNATURE_INK_MM.width}mm`}
      height={`${OIC_SIGNATURE_INK_MM.height}mm`}
      viewBox={signatureViewBox()}
      role="img"
      aria-label="Signature of the Officer in Charge"
      style={{ display: 'inline-block', overflow: 'visible', verticalAlign: 'middle' }}
    >
      <InkPath strokes={strokes} penUnits={OIC_SIGNATURE_PEN_UNITS} />
    </svg>
  );
}

/**
 * The mark itself, from the strokes the desk drew. Both hands on this face are drawn with it.
 *
 * `penUnits` is a parameter and not a constant because the two boxes are not the same size: the
 * Principal's svg is 1:1 with the pad its width is measured from, and the Officer's is scaled down into
 * a cell. A pen stated in millimetres would be correct on one face and half as thick on the other.
 */
function InkPath({
  strokes,
  penUnits = PRINCIPAL_SIGNATURE_PEN_MM,
}: {
  strokes: PrincipalSignature;
  penUnits?: number;
}): ReactNode {
  return (
    <path
      d={signaturePathData(strokes)}
      fill="none"
      stroke="var(--color-ink)"
      strokeWidth={penUnits}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

/**
 * The band's space for that ink.
 *
 * The same flexible box the empty band used, now holding the signature at its bottom edge so the mark
 * sits on the white directly above the rule it signs. A card nobody signed leaves the box empty, which
 * is the printed behaviour this band had before the desk could draw on it.
 */
const SIGNATORY_INK_AREA: CSSProperties = {
  flex: '1 1 auto',
  minHeight: 0,
  minWidth: 0,
  display: 'flex',
  alignItems: 'flex-end',
  justifyContent: 'center',
};

const BACK_TEXT: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '0.7mm',
};

/** A heading that owns a band of its own sits at the bottom of it, touching what it labels. */
const BACK_HEADING_BAND: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'flex-end',
};

const BACK_HEADING: CSSProperties = {
  margin: 0,
  fontSize: '5.4pt',
  fontWeight: 700,
  fontStyle: 'italic',
  letterSpacing: '0.1em',
  textTransform: 'uppercase',
  textAlign: 'center',
  color: 'var(--color-brand-700)',
  borderBottom: '0.2mm solid var(--color-brand-700)',
  paddingBottom: '0.5mm',
};

const IMPORTANT_HEADING: CSSProperties = {
  margin: 0,
  fontSize: '5.8pt',
  fontWeight: 700,
  letterSpacing: '0.3em',
  textTransform: 'uppercase',
  textAlign: 'center',
};

const BACK_NOTICE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '1.2mm',
};

const NOTICE_PARAGRAPH: CSSProperties = {
  margin: 0,
  fontSize: '5pt',
  lineHeight: 1.45,
  textAlign: 'center',
};

/** The stamp grid's columns, read off the constants the across-the-card arithmetic adds up. */
const STAMP_YEAR_MM = BACK_STAMP_COLUMNS_MM.schoolYear;
const STAMP_INITIALS_MM = BACK_STAMP_COLUMNS_MM.initials;

/**
 * The grid, as a table.
 *
 * `border-collapse` is the reason: every cell declares the same hairline and the browser draws one
 * line where two meet, which is what the reference's ruled boxes look like. Divs would need each edge
 * decided cell by cell, and the widths would have to carry the borders they share.
 *
 * The Officer's ink is a cell of this table now, in the box the office chose. It used to be a layer
 * positioned over the rules, which is the only reason the band ever needed to be a containing block.
 */
const STAMP_TABLE: CSSProperties = {
  width: '100%',
  height: '100%',
  borderCollapse: 'collapse',
  tableLayout: 'fixed',
};

/**
 * The band the grid prints in, inset by the width of its own outside rule.
 *
 * The band clips what it is given, and a collapsed table draws half of its outer border outside the
 * box it was laid out in - so a table the exact width of the band loses the outer tenth of a
 * millimetre of all four of its lines, and the office sees a box whose outline was cut. The padding
 * is charged to the band's own box, so the cells keep the widths their ink was measured against.
 */
const STAMP_BAND: CSSProperties = { padding: `${BACK_STAMP_INSET_MM}mm` };

const STAMP_CELL: CSSProperties = {
  border: `0.2mm solid var(--color-brand-700)`,
  fontSize: '5pt',
  fontWeight: 700,
  textAlign: 'center',
  overflowWrap: 'anywhere',
};

/**
 * Each Initials cell the office chose, and the padding a chosen cell gives up to hold the ink.
 *
 * A cell's default padding is a browser pixel, which is a fifth of the air the ink box leaves between
 * itself and the rules; a signature that will not fit beside it is a signature that prints over the
 * column beside it. The typed cells keep their padding, because that is what the school's own card
 * looks like and this change is about where the Officer signs, not about how a year is set.
 */
const SIGNED_STAMP_CELL: CSSProperties = { padding: 0 };

const STAMP_HEAD: CSSProperties = {
  fontSize: '4.6pt',
  letterSpacing: '0.1em',
  textTransform: 'uppercase',
  background: 'var(--color-brand-700)',
  color: '#ffffff',
};

/**
 * Whether this cell is one of the boxes the Officer in Charge signs in.
 *
 * The list is clamped once in print-layout.ts, so a box naming a row this card's grid does not have has
 * already been moved up to the first row; by the time the table asks this question, every entry names a
 * real rectangle. Row first, then the column the paper reads left to right, which is how the standing
 * record stores the list and how the desk's checkboxes label it. The School Year column is not askable
 * and so is never matched.
 */
function isChosenOicCell(
  card: Pick<CardFaceData, 'oicCells'>,
  row: number,
  column: OicSignableColumn,
): boolean {
  return card.oicCells.some((cell) => sameOicCell(cell, { row, column }));
}

const SIGNATORY_BAND: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: '0.5mm',
};

const SIGNATORY_NAME: CSSProperties = {
  margin: 0,
  fontSize: '5.6pt',
  fontWeight: 700,
  textAlign: 'center',
};

const SIGNATORY_RULE: CSSProperties = {
  width: '34mm',
  borderBottom: '0.25mm solid var(--color-ink)',
};

const SIGNATORY_TITLE: CSSProperties = {
  margin: 0,
  fontSize: '5pt',
  letterSpacing: '0.14em',
  textAlign: 'center',
};

/**
 * One `Label  value` line of the back.
 *
 * The reference underlines what it prints rather than boxing it, and the rule runs under every line a
 * wrapped address takes - which is what `text-decoration` does and a border on the box does not. A
 * field with nothing to print still gets its rule, because that is how the school's own card treats
 * a value nobody filled in: printed to be written on.
 */
function BackLine({ label, value }: { label: string; value: string | null }): ReactNode {
  return (
    <p style={BACK_LINE}>
      <span style={{ fontWeight: 700 }}>{label}</span>{' '}
      <span style={{ textDecoration: 'underline' }}>{value?.trim() || '\u00A0'}</span>
    </p>
  );
}

const BACK_LINE: CSSProperties = {
  margin: 0,
  fontSize: '5.4pt',
  lineHeight: 1.4,
  overflowWrap: 'anywhere',
};
