import { describe, expect, it } from 'vitest';

import {
  ACADEMIC_CLUSTERS,
  ALL_CLUSTERS,
  CLUSTER_MESSAGE,
  CLUSTERS_BY_TRACK,
  GRADES,
  GRADE_MESSAGE,
  TECHPRO_CLUSTERS,
  TRACKS,
  TRACK_MESSAGE,
  clustersForTrack,
  isClusterForTrack,
  isGrade,
  isTrack,
} from '../src/programmes.js';

/**
 * The programme the school offers, as the school states it.
 *
 * These lists are not this project's invention, and nothing else in the repository can tell that a
 * cluster has gone missing from one of them: the dropdown offers whatever the array holds, the API
 * refuses what it does not hold, and the card prints the answer that survives both. So the content
 * is pinned here, cluster by cluster, in the order the school wrote it down - the one place a
 * dropped or renamed entry has to be noticed.
 */

describe('the grades', () => {
  it('are the two senior high years, grade before track on every surface', () => {
    expect(GRADES).toEqual(['11', '12']);
    expect(isGrade('11')).toBe(true);
    expect(isGrade('Grade 10')).toBe(false);
    expect(isGrade('')).toBe(false);
  });
});

describe('the tracks', () => {
  it('are the two the school runs', () => {
    expect(TRACKS).toEqual(['Academic Track', 'TechPro Track']);
    expect(isTrack('TechPro Track')).toBe(true);
    // The old word for the same box. A value like this is what a card filed before the lists
    // existed holds, and it is deliberately not one of the answers any more.
    expect(isTrack('BS Information Technology')).toBe(false);
  });
});

describe('the clusters', () => {
  it('are the five under the academic track', () => {
    expect(ACADEMIC_CLUSTERS).toEqual([
      'Arts, Social Sciences, and Humanities',
      'Business and Entrepreneurship',
      'Science, Technology, Engineering, and Mathematics (STEM)',
      'Sports, Health, and Wellness',
      'Field Experience',
    ]);
  });

  it('are the ten under the TechPro track', () => {
    expect(TECHPRO_CLUSTERS).toEqual([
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
    ]);
  });

  it('belong to exactly one track each', () => {
    // Fifteen names between the two tracks and none of them shared: a cluster listed twice would
    // make `isClusterForTrack` a question with two answers.
    expect(ALL_CLUSTERS).toHaveLength(15);
    expect(new Set(ALL_CLUSTERS).size).toBe(ALL_CLUSTERS.length);
    expect([...ACADEMIC_CLUSTERS, ...TECHPRO_CLUSTERS].sort()).toEqual([...ALL_CLUSTERS].sort());
  });

  it('are offered only under the track that owns them', () => {
    expect(clustersForTrack('Academic Track')).toEqual(CLUSTERS_BY_TRACK['Academic Track']);
    expect(clustersForTrack('TechPro Track')).toEqual(CLUSTERS_BY_TRACK['TechPro Track']);
    expect(isClusterForTrack('TechPro Track', 'Maritime')).toBe(true);
    expect(isClusterForTrack('Academic Track', 'Maritime')).toBe(false);
    expect(isClusterForTrack('TechPro Track', 'Field Experience')).toBe(false);
  });

  it('offer nothing at all for a track the lists do not know', () => {
    // An application filed before these lists existed, or one whose track was cleared. Guessing the
    // union here would let a student confirm a pairing the school never offered.
    expect(clustersForTrack(null)).toEqual([]);
    expect(clustersForTrack(undefined)).toEqual([]);
    expect(clustersForTrack('BS Criminology')).toEqual([]);
    expect(isClusterForTrack(null, 'Maritime')).toBe(false);
    expect(isClusterForTrack('TechPro Track', null)).toBe(false);
  });
});

describe('the sentences the boxes and the API share', () => {
  it('name the answers they refused', () => {
    expect(GRADE_MESSAGE).toBe('Choose 11 or 12.');
    expect(TRACK_MESSAGE).toBe('Choose Academic Track or TechPro Track.');
    expect(CLUSTER_MESSAGE).toBe('Choose a cluster that belongs to the track.');
  });
});
