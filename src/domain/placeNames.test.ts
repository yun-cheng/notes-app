import { describe, expect, it } from 'vitest';
import { cityOf, findTowns, nearestTown, placesOf, readGazetteer, townLabel } from './placeNames';

const g = readGazetteer(['London\tGB\t51.51\t-0.13', 'Kyoto\tJP\t35.02\t135.75', 'Brixton\tGB\t51.46\t-0.11', 'Uji\tJP\t34.89\t135.80', 'Lisbon\tPT\t38.72\t-9.14', 'Łódź\tPL\t51.77\t19.46', ''].join('\n'));

describe('naming places on the device', () => {
  it('names a place by the town it’s in or near, a city winning over a suburb about as near', () => {
    expect(nearestTown(g, { lat: 34.9671, lng: 135.7727 })?.name).toBe('Kyoto');
    expect(nearestTown(g, { lat: 51.4613, lng: -0.1156 })?.name).toBe('Brixton');
    expect(nearestTown(g, { lat: 51.49, lng: -0.12 })?.name).toBe('London');
    expect(nearestTown(g, { lat: 0, lng: -30 })).toBeNull();
    // As a city, Brixton is London.
    expect(cityOf(g, { lat: 51.4613, lng: -0.1156 })?.name).toBe('London');
  });

  it('finds towns by how their name starts, whatever the case or accents', () => {
    expect(findTowns(g, 'ky').map((t) => t.name)).toEqual(['Kyoto']);
    expect(findTowns(g, 'lodz').map((t) => t.name)).toEqual(['Łódź']);
    expect(findTowns(g, 'l').map((t) => t.name)).toEqual([]);
  });

  it('says the country in the reader’s language', () => {
    expect(townLabel(g.towns[1], 'en')).toBe('Kyoto, Japan');
  });

  it('counts the places written in most, each with its newest photo', () => {
    const points = [
      { id: 'a', kind: 'entry', lat: 35.01, lng: 135.76, at: 3 },
      { id: 'p1', kind: 'photo', lat: 35.0, lng: 135.77, at: 1 },
      { id: 'p2', kind: 'photo', lat: 35.03, lng: 135.74, at: 2 },
      { id: 'b', kind: 'entry', lat: 38.71, lng: -9.13, at: 4 },
      { id: 'c', kind: 'entry', lat: 51.46, lng: -0.11, at: 5 },
    ];
    expect(placesOf(g, points).map((p) => [p.town.name, p.count, p.cover])).toEqual([
      ['Kyoto', 3, 'p2'],
      ['London', 1, null],
      ['Lisbon', 1, null],
    ]);
  });
});
