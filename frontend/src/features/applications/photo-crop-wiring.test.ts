import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * What the cropper replaced, and what it deliberately did not reach for.
 *
 * The unit tests beside `photo-crop.ts` prove the geometry. What they cannot reach is the wiring, and
 * the wiring is where the three promises this feature makes would quietly break: that the bytes the
 * school stores are a crop rather than the student's original file, that nothing behind the
 * photograph changed to make cropping possible, and that each surface frames a face in the shape that
 * surface ruled on - the student's square and the card desk's 3:4 portrait, from one component. All
 * three live in JSX this suite has no DOM to render, so the sources are read as text and the
 * assertions are about which component sits in which slot, which bytes are handed to which mutation
 * and which constant is handed to which frame - ordering and identity, never layout.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const STUDENT_PAGE = sourceOf('../../components/applications/ApplicationSubmission.tsx');
const CROPPER = sourceOf('../../components/applications/PhotoCropper.tsx');
const DESK = sourceOf('../../pages/admin/PrintIdPage.tsx');
const UPLOADER = sourceOf('../../components/applications/DocumentUpload.tsx');
const FRONTEND_MANIFEST = sourceOf('../../../package.json');

/** The prose is deliberately about the canvas it refuses to touch, so it is not evidence. */
const CODE = CROPPER.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('the student page', () => {
  it('puts the cropper where the photograph picker used to be', () => {
    expect(STUDENT_PAGE).toContain("import { PhotoCropper } from './PhotoCropper';");
    expect(STUDENT_PAGE).toMatch(/<PhotoCropper\b/u);
    expect(STUDENT_PAGE).toContain('document={application.documents.photo}');
  });

  it('asks for a square frame, in words the model can check', () => {
    // The page does not draw a rectangle and does not name a ratio; it picks the constant that the
    // unit tests prove is 1:1. Swap it for the desk's and the geometry below this file changes shape.
    expect(STUDENT_PAGE).toContain(
      "import { SQUARE_CROP_ASPECT } from '../../features/applications/photo-crop';",
    );
    expect(STUDENT_PAGE).toContain('aspect={SQUARE_CROP_ASPECT}');
    expect(STUDENT_PAGE).not.toContain('PORTRAIT_CROP_ASPECT');
  });

  it('leaves the signature on the pad', () => {
    // Half a migration is the bug here: the photograph is framed, the signature is drawn, and a page
    // that still offered a scanned-signature picker would be offering two ways to do one thing.
    expect(STUDENT_PAGE).toMatch(/<SignaturePad\b/u);
    expect(STUDENT_PAGE).not.toMatch(/<DocumentUpload\b/u);
  });

  it('says what the photograph box now does', () => {
    expect(STUDENT_PAGE).toContain('The photograph comes off your device');
    expect(STUDENT_PAGE).toContain('to a square and re-made on your device');
    // The stored ceiling still comes from the shared contract, not from a number typed into copy.
    expect(STUDENT_PAGE).toContain('MAX_DOCUMENT_BYTES_DESCRIPTION');
  });
});

describe('the bytes that are sent', () => {
  it('are the crop, and never the file the student chose', () => {
    // The whole feature is this one line: the picker's File is decoded and discarded, and what goes
    // on the wire is a File made from the encoded rectangle. Anything else would store a 12 MB
    // photograph behind a picture that looks cropped on screen.
    expect(CROPPER).toContain('const file = new File([encoded.blob], CROP_FILE_NAME');
    expect(CROPPER).toContain("{ kind: 'photo', file, onProgress: setFraction }");
    expect(CODE.match(/upload\.mutate\(/gu)).toHaveLength(1);
    expect(CODE.match(/new File\(/gu)).toHaveLength(1);
  });

  it('goes through the upload that already exists', () => {
    // No new route, field, column or migration: a crop is an ordinary document as far as the API knows.
    expect(CROPPER).toContain('useUploadDocument(');
    expect(CROPPER).toContain('useUploadOfficeDocument(officeStudentId, applicationId)');
    expect(CROPPER).not.toContain('/api/v1');
  });

  it("runs the server's own checks on its own output before sending it", () => {
    expect(CROPPER).toContain("checkSelection('photo'");
    expect(CROPPER).toContain("checkDimensions('photo'");
    expect(CROPPER).toContain('sniffImageFormat(head)');
  });

  it('walks the ladder of encodings rather than guessing one', () => {
    // A JPEG's size is not a function of its pixels alone, so the only honest input is the bytes that
    // came back - and a bounded walk is the only thing that cannot spin forever.
    expect(CROPPER).toContain('CROP_LADDER[attempt]');
    expect(CROPPER).toContain('nextLadderStep(attempt, encoded.blob.size)');
    expect(CROPPER).toContain("outcome.kind === 'exhausted'");
  });
});

describe('the ceilings', () => {
  it('are read from the model, not typed into the component', () => {
    // Two ceilings now live side by side - what the browser opens and what the server stores - and a
    // second copy of either number is a second answer to the same question.
    expect(CODE).not.toMatch(/\b\d{6,}\b/u);
    expect(CROPPER).toContain('MAX_INPUT_BYTES');
    expect(CROPPER).toContain('MAX_DOCUMENT_BYTES_DESCRIPTION');
  });

  it('do not put the upload limit back on the file the student picks', () => {
    // The point of the feature: a 6 MB phone photo opens here. If the picker's own check were still
    // `checkSelection`, the cropper would refuse exactly the files it exists to accept.
    expect(CROPPER).toContain('inputByteRefusal(file.size)');
    expect(CROPPER).toContain('inputRefusal(file.size, size)');
    expect(CROPPER).not.toContain("checkSelection('photo', { sizeBytes: file.size");
  });
});

describe('the geometry', () => {
  it('comes from the model in every direction', () => {
    // A number that decides where the frame is would otherwise be a second, untested answer to the
    // student's drag. The component maps pointers and draws; the model decides.
    for (const forbidden of ['3 / 4', '4 / 3', '0.75', '1.333']) {
      expect(CODE).not.toContain(forbidden);
    }

    for (const of of [
      'imageLayout(',
      'displayBox(',
      'initialCropBox(',
      'translateCropBox(',
      'cornerCropBox(',
      'cornerAt(',
      'zoomCropBox(',
      'outputSize(',
    ]) {
      expect(CROPPER).toContain(of);
    }
  });

  it('draws a decoded picture, not an element the browser scales for it', () => {
    expect(CROPPER).toContain('createImageBitmap(file)');
    expect(CROPPER).toContain('drawImage(bitmap, crop.x, crop.y, crop.width, crop.height');
    expect(CODE).not.toContain('<img');
    expect(CODE).not.toMatch(/object-fit/u);
  });

  it('closes the decoded picture when it is done with it', () => {
    // A bitmap is an OS-level handle on somebody's photograph, and a cropper that leaves one open on
    // every failed attempt leaks memory a student cannot see or clear.
    expect(CROPPER).toContain('bitmapRef.current?.close()');
    expect(CROPPER).toContain('bitmap.close()');
  });
});

describe('a student who cannot drag', () => {
  it('has the same frame through the keyboard', () => {
    expect(CROPPER).toContain('onKeyDown={keys}');
    expect(CROPPER).toContain('tabIndex={0}');
    expect(CROPPER).toContain('cropKeyStepPx(box)');
    // Only the keys this control understands stop the page, so Tab still moves focus.
    expect(CROPPER).toContain('event.preventDefault()');
  });

  it('is told the frame keeps its shape, and what it will cost', () => {
    // The sentence has to name the shape the page asked for, so it is built from the same constant
    // the geometry is - a copy that said "square" above a 3:4 frame would be a lie with a test pass.
    expect(CROPPER).toContain('The frame stays ${describeCropAspect(aspect)}');
    expect(CROPPER).toContain('MIN_PRINT_WIDTH_PX');
    expect(CROPPER).toContain('isBelowPrintFloor(box)');
  });

  it('keeps an escape hatch to the desk', () => {
    expect(CROPPER).toContain('The ID card desk can attach a cropped photograph for you.');
    // Kept as written, and now only half true: the owner's ruling of 2026-11-23 took the desk's own
    // file picker away, so the desk frames what is already filed and attaches nothing. The sentence
    // belongs to the student's page, which is outside that ruling, so it stays pinned here until the
    // owner says otherwise - see `the card desk` below for what the desk now offers.
    expect(DESK).toMatch(/<PhotoCropper\b/u);
    expect(UPLOADER).toContain('type="file"');
  });
});

describe('the card desk', () => {
  it('shows the stored photograph and takes no file of its own', () => {
    // The desk prints the card, so the picture behind the frame is the one the student or the counter
    // filed. On 2026-11-23 the owner ruled that the zoom and the drag are enough here, and the picker
    // that used to sit under the photograph went; `picker={false}` is that ruling.
    expect(DESK).toContain(
      "import { PhotoCropper } from '../../components/applications/PhotoCropper';",
    );
    expect(DESK).toContain('document={application.documents.photo}');
    expect(DESK).not.toContain('kind="photo"');
    const starts = DESK.indexOf('<PhotoCropper');
    expect(DESK.slice(starts, DESK.indexOf('/>', starts))).toContain('picker={false}');
  });

  it('sends the desk upload, not the student one', () => {
    // One prop chooses between `POST /applications/:id/documents` and `POST /students/:id/documents`.
    // Without it the office would be asking for a student's own write path, on an application whose
    // editing window closed the day it was approved.
    const starts = DESK.indexOf('<PhotoCropper');
    const photoSlot = DESK.slice(starts, DESK.indexOf('/>', starts));
    expect(photoSlot).toContain('officeStudentId={student.id}');
    expect(photoSlot).toContain('applicationId={application.id}');
  });

  it('asks for a 3:4 portrait, and says so in its own copy', () => {
    // Ruled back on 2026-11-20: the desk cuts the picture that goes on the card, and the card's slot
    // is 22 x 28 mm. The student's square is a deliberate loss of the slot's width; the desk has no
    // reason to inherit it, so the same component is handed the other constant.
    expect(DESK).toContain(
      "import { PORTRAIT_CROP_ASPECT } from '../../features/applications/photo-crop';",
    );
    const starts = DESK.indexOf('<PhotoCropper');
    expect(DESK.slice(starts, DESK.indexOf('/>', starts))).toContain(
      'aspect={PORTRAIT_CROP_ASPECT}',
    );
    // The desk used to say the shape in a paragraph under the section heading. That sentence went on
    // the owner's ruling of 2026-11-23, which wanted the space back - so the check moves to the one
    // place the shape is still spoken: the line the operator reads while the frame is being moved,
    // which names the aspect the page handed in.
    expect(DESK).not.toContain('3:4 portrait');
    expect(CROPPER).toContain('The frame stays ${describeCropAspect(aspect)}');
    expect(DESK).not.toContain('SQUARE_CROP_ASPECT');
  });

  it('leaves the signature on the plain picker, and hides its button', () => {
    // Ruled in, not overlooked: an operator with a scanned signature on paper has nothing to frame,
    // so this slot is the shared uploader and not the cropper. On 2026-11-23 the same ruling that
    // took the photograph's button also took this one - the desk shows the filed signature.
    expect(DESK).toMatch(/<DocumentUpload\b/u);
    expect(DESK).toContain('kind="signature"');
    expect(DESK.match(/<DocumentUpload\b/gu)).toHaveLength(1);
    // Read from the slot, not the page: the ruling sits in a comment beside it, and a sentence is not
    // a prop.
    const starts = DESK.indexOf('<DocumentUpload');
    expect(DESK.slice(starts, DESK.indexOf('/>', starts))).toContain('picker={false}');
    expect(DESK).not.toMatch(/<SignaturePad\b/u);
  });

  it('does not send the desk to itself', () => {
    // The student-facing sentence points at the card desk. Printed under the desk's own control
    // it would tell an operator to queue at the counter they are standing behind.
    expect(CROPPER).toContain('!source && officeStudentId === undefined');
  });
});

describe('one cropper, two shapes', () => {
  it('is told the shape rather than choosing one', () => {
    // Required, not defaulted. A prop with a default is a page that forgot to say which surface it is
    // and quietly borrows the other one's frame; a missing required prop is a compile error, which is
    // the whole reason the aspect is the last argument of every function in the model too.
    expect(CROPPER).toContain('aspect: CropAspect;');
    expect(CROPPER).not.toMatch(/aspect\?:/u);
    expect(CROPPER).toContain('type CropAspect');
  });

  it('passes that shape to every rule the frame is measured by', () => {
    for (const threaded of [
      'initialCropBox(size, aspect)',
      'initialCropBox(source, aspect)',
      'cornerCropBox(state.start, state.corner, point, source, aspect)',
      'translateCropBox(box, dx, dy, source, aspect)',
      'zoomCropBox(box, KEY_ZOOM_IN, source, aspect)',
      'zoomCropBox(box, KEY_ZOOM_OUT, source, aspect)',
    ]) {
      expect(CROPPER).toContain(threaded);
    }
  });

  it('never mentions either constant itself', () => {
    // If the component named a shape, one of the two pages would be wrong and both would look right.
    expect(CODE).not.toContain('SQUARE_CROP_ASPECT');
    expect(CODE).not.toContain('PORTRAIT_CROP_ASPECT');
    expect(CODE).not.toMatch(/width: 3, height: 4/u);
    expect(CODE).not.toMatch(/width: 1, height: 1/u);
  });

  it('is the same component in both slots', () => {
    // The rule against duplicating the logic is checkable as an import: exactly two pages use the
    // cropper, and nothing outside `photo-crop.ts` computes a frame.
    expect(STUDENT_PAGE.match(/from '\.\/PhotoCropper'/gu)).toHaveLength(1);
    expect(DESK.match(/from '\.\.\/\.\.\/components\/applications\/PhotoCropper'/gu)).toHaveLength(
      1,
    );
    expect(CODE.match(/from '\.\.\/\.\.\/features\/applications\/photo-crop'/gu)).toHaveLength(1);
  });
});

describe('the dependency that was not installed', () => {
  it('has nothing in the manifest that crops an image', () => {
    // Every crop library hides the rectangle arithmetic behind a renderer, and the arithmetic is the
    // part this feature can get wrong. Drawing it by hand is the 2026-11-19 decision.
    const manifest = JSON.parse(FRONTEND_MANIFEST) as { dependencies?: Record<string, string> };
    const names = Object.keys(manifest.dependencies ?? {});

    expect(names.filter((name) => /crop|canvas|image|fabric|konva|thumb/iu.test(name))).toEqual([]);
  });
});
