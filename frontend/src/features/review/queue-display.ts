/**
 * The letters a queue row wears when the student has no picture.
 *
 * The review row prints one name - `id_applications.full_name`, which is what the student typed or the
 * counter typed for them - so unlike the roster, which holds first and last in two columns, there is
 * nothing here to hand to `avatarInitials`. Splitting the name the row shows is the honest version of
 * the same rule: the letters come from the words the administrator is reading, so an avatar cannot
 * disagree with the name beside it.
 */
export function initialsFromFullName(fullName: string): string {
  const parts = fullName.split(/\s+/).filter((part) => part !== '');
  const last = parts.length > 1 ? (parts[parts.length - 1] ?? '') : '';

  return `${(parts[0] ?? '').charAt(0)}${last.charAt(0)}`.toUpperCase();
}
