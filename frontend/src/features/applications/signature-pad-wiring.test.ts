import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * What the signature pad replaced, and what it deliberately did not.
 *
 * The unit tests beside `signature-pad.ts` prove the geometry. What they cannot reach is the
 * wiring, and the wiring is where the two promises this feature makes would quietly break: that a
 * student signs rather than photographs, and that the card desk shows the signature without asking
 * for one. Both live in JSX
 * that this suite has no DOM to render, so the sources are read as text and the assertions are
 * about which component sits in which slot - ordering and identity, never layout.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const STUDENT_PAGE = sourceOf('../../components/applications/ApplicationSubmission.tsx');
const PAD = sourceOf('../../components/applications/SignaturePad.tsx');
const DESK = sourceOf('../../pages/admin/PrintIdPage.tsx');
const UPLOADER = sourceOf('../../components/applications/DocumentUpload.tsx');
const FRONTEND_MANIFEST = sourceOf('../../../package.json');

describe('the student page', () => {
  it('puts the pad where the signature picker used to be', () => {
    expect(STUDENT_PAGE).toContain("import { SignaturePad } from './SignaturePad';");
    expect(STUDENT_PAGE).toMatch(/<SignaturePad\b/u);
    expect(STUDENT_PAGE).toContain('document={application.documents.signature}');
  });

  it('gives the photograph to the cropper, not to the plain picker', () => {
    // The signature became a pad on 2026-11-19 and the photograph became a frame on the same day: a
    // phone camera does not make ID photographs, so a student who has a big picture is not told to go
    // and make a small one. One component per box, and neither of them the file picker.
    expect(STUDENT_PAGE).toMatch(/<PhotoCropper\b/u);
    expect(STUDENT_PAGE).toContain('document={application.documents.photo}');
    expect(STUDENT_PAGE).not.toMatch(/<DocumentUpload\b/u);
    expect(STUDENT_PAGE).not.toContain('kind="photo"');
  });

  it('takes the file picker away from the signature', () => {
    expect(STUDENT_PAGE).not.toContain('kind="signature"');
  });

  it('says what each of the two boxes now is', () => {
    expect(STUDENT_PAGE).toContain('The signature is drawn, not photographed');
    expect(STUDENT_PAGE).toContain('The photograph comes off your device');
    // Both ceilings still come from the shared contract, not from a number typed into copy.
    expect(STUDENT_PAGE).toContain('MAX_DOCUMENT_BYTES_DESCRIPTION');
  });

  it('points the missing-item list at the pad, in both places it appears', () => {
    const confirmationPage = sourceOf('../../pages/StudentApplicationPage.tsx');

    for (const source of [STUDENT_PAGE, confirmationPage]) {
      expect(source).toContain("signature: 'A signature drawn on the pad.'");
    }
  });
});

describe('the pad', () => {
  it('draws with a pointer and never with a file picker', () => {
    expect(PAD).toContain('onPointerDown');
    expect(PAD).toContain('setPointerCapture');
    // No scrolling while signing: a finger that drags the page is not a stroke.
    expect(PAD).toContain('touch-none');

    expect(PAD).not.toContain('type="file"');
    expect(PAD).not.toMatch(/<input\b/u);
  });

  it('sends the drawing through the upload that already exists', () => {
    // A canvas hands back a Blob, and the mutation takes a File. Wrapping is the whole
    // integration - no new route, no new field, nothing for the backend to learn.
    expect(PAD).toContain('new File([bytes], PAD_FILE_NAME, { type: PAD_FILE_MIME })');
    expect(PAD).toContain("kind: 'signature'");
    expect(PAD).not.toContain('/api/v1');
  });

  it("runs the server's own checks on its own output before sending it", () => {
    expect(PAD).toContain("checkSelection('signature'");
    expect(PAD).toContain("checkDimensions('signature'");
    expect(PAD).toContain('hasSignatureInk');
  });

  it('reaches the route the surface was given, and no other', () => {
    // The desk's mutation names a student, so it is taken up only by a surface that was handed that
    // id. Both mutations exist on every render - a hook cannot be chosen conditionally - and the
    // switch is what the send goes through, which is why the student page's pad, rendered with no
    // `officeStudentId`, still cannot write to somebody else's record.
    expect(PAD).toContain('officeStudentId === undefined ? applicationId : undefined');
    expect(PAD).toContain('useUploadOfficeDocument(officeStudentId, applicationId)');
    expect(PAD).toContain(
      'const upload = officeStudentId === undefined ? studentUpload : officeUpload;',
    );

    // The slot, not the page - prose about the pad is not wiring.
    const starts = STUDENT_PAGE.indexOf('<SignaturePad');
    expect(STUDENT_PAGE.slice(starts, STUDENT_PAGE.indexOf('/>', starts))).not.toContain(
      'officeStudentId',
    );
  });

  it('shows the signature on file until there is a new one', () => {
    expect(PAD).toContain('<DocumentImage document={stored} kind="signature" />');
  });
});

describe('the card desk', () => {
  it('shows the filed signature and takes no file of its own', () => {
    // The desk keeps the upload shape rather than the pad - an operator has the paper in hand. What it
    // gave up on 2026-11-23 is the button: the owner ruled that the zoom and the drag are the desk's
    // job, and filing a signature belongs to the screens that take paperwork.
    expect(DESK).toMatch(/<DocumentUpload\b/u);
    expect(DESK).toContain('kind="signature"');
    // The slot, not the page - the desk's own comment quotes the prop, and prose is not wiring.
    const starts = DESK.indexOf('<DocumentUpload');
    expect(DESK.slice(starts, DESK.indexOf('/>', starts))).toContain('picker={false}');
    expect(DESK).not.toMatch(/<SignaturePad\b/u);
  });

  it('keeps the picker for the surfaces that still offer it', () => {
    // The desk's silence is a prop, not a deletion: the button and its format line are still in the
    // component, which the replacement form renders with the default to attach an affidavit. The
    // counter's manual form gave up its signature picker on 2026-11-24 and draws on the pad instead.
    expect(UPLOADER).toContain('Choose a scanned signature');
    expect(UPLOADER).toContain('type="file"');
    expect(UPLOADER).toContain('picker = true');
  });
});

describe('the dependency that was not installed', () => {
  it('has nothing in the manifest that draws a signature', () => {
    // Declining `signature_pad` was the 2026-11-06 decision; drawing by hand is the 2026-11-19
    // one. Neither bought a library.
    const manifest = JSON.parse(FRONTEND_MANIFEST) as { dependencies?: Record<string, string> };
    const names = Object.keys(manifest.dependencies ?? {});

    expect(names.filter((name) => /signature|hand|draw|pad/iu.test(name))).toEqual([]);
  });
});
