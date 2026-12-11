/**
 * The programme a senior high student belongs to.
 *
 * Three choices, asked in this order: the grade, the track that grade is organised under, and the
 * cluster inside that track. The lists are the school's, so they live here rather than in the box
 * that renders them - the request schema refuses a value off the same list the dropdown offers, and
 * a card prints whichever one the student chose.
 *
 * The third list is only ever read through {@link clustersForTrack}. A cluster belongs to exactly
 * one track, so an answer that pairs `Maritime` with `Academic Track` is not a preference the
 * school has to honour but a contradiction that would be printed on plastic.
 */

/**
 * The two senior high grades.
 *
 * The word is carried by the box's own label and by the card's `Grade` line, so the value the
 * student chooses - and the value the row stores - is the bare number.
 */
export const GRADES = ['11', '12'] as const;
export type Grade = (typeof GRADES)[number];

/** The two tracks a senior high student is enrolled under. */
export const TRACKS = ['Academic Track', 'TechPro Track'] as const;
export type Track = (typeof TRACKS)[number];

/** The five clusters offered under the academic track. */
export const ACADEMIC_CLUSTERS = [
  'Arts, Social Sciences, and Humanities',
  'Business and Entrepreneurship',
  'Science, Technology, Engineering, and Mathematics (STEM)',
  'Sports, Health, and Wellness',
  'Field Experience',
] as const;

/** The ten clusters offered under the TechPro track. */
export const TECHPRO_CLUSTERS = [
  'Aesthetic, Wellness, and Human Care',
  'Agri-Fishery Business and Food Innovation',
  'Artisanry and Creative Enterprise',
  'Automotive and Small Engine Technologies',
  'Construction and Building Technology',
  'Creative Arts and Design Technology',
  'Hospitality and Tourism (HAT)',
  'ICT Support and Computer Programming Technologies',
  'Industrial Technologies',
  'Maritime',
] as const;

export type Cluster = (typeof ACADEMIC_CLUSTERS)[number] | (typeof TECHPRO_CLUSTERS)[number];

/** Every cluster the school offers, under either track. No cluster appears twice. */
export const ALL_CLUSTERS: readonly Cluster[] = [...ACADEMIC_CLUSTERS, ...TECHPRO_CLUSTERS];

/** The clusters one track offers, in the order the school lists them. */
export const CLUSTERS_BY_TRACK: Record<Track, readonly string[]> = {
  'Academic Track': ACADEMIC_CLUSTERS,
  'TechPro Track': TECHPRO_CLUSTERS,
};

export function isGrade(value: string): value is Grade {
  return (GRADES as readonly string[]).includes(value);
}

export function isTrack(value: string): value is Track {
  return (TRACKS as readonly string[]).includes(value);
}

/**
 * The clusters to offer for a track, or nothing at all.
 *
 * An unrecognised track gets an empty list rather than a guessed one. That is what an application
 * filed before these lists existed holds in its track column, and offering the union of both
 * tracks' clusters there would let someone confirm a pairing the school never offered.
 */
export function clustersForTrack(track: string | null | undefined): readonly string[] {
  return track !== null && track !== undefined && isTrack(track) ? CLUSTERS_BY_TRACK[track] : [];
}

/** Whether a cluster is one of the clusters that belong under that track. */
export function isClusterForTrack(
  track: string | null | undefined,
  cluster: string | null | undefined,
): boolean {
  if (track === null || track === undefined || cluster === null || cluster === undefined) {
    return false;
  }
  return clustersForTrack(track).includes(cluster);
}

/** Copy for a value the lists do not carry, so the box and the API say the same thing. */
export const GRADE_MESSAGE = `Choose ${GRADES.join(' or ')}.`;
export const TRACK_MESSAGE = `Choose ${TRACKS.join(' or ')}.`;
export const CLUSTER_MESSAGE = 'Choose a cluster that belongs to the track.';
