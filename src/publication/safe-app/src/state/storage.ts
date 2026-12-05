import {  DealMap, RecordMap } from './types.js';
import type { PetNameMap } from './pet-name.store.js';

const RECORDS_STORAGE_KEY = 'records';
const DEALS_STORAGE_KEY = 'deals';
const ROOT_STORAGE_KEY = 'root';
const OFFERS_STORAGE_KEY = 'offers';
const PIECES_STORAGE_KEY = 'pieces';
const PET_NAMES_STORAGE_KEY = 'pet-names';
const UNPUBLISHED_STORAGE_KEY = 'unpublished';

export function loadRootFromStorage(): string | null {
  try {
    const stored = localStorage.getItem(ROOT_STORAGE_KEY);
    if (stored) return stored;
  } catch (e) {
    console.warn('Failed to load record from localStorage:', e);
  }
  return null;
}

export function saveRootToStorage(record: string | null): void {
  try {
    if (record === null) {
      localStorage.removeItem(ROOT_STORAGE_KEY);
    } else {
      localStorage.setItem(ROOT_STORAGE_KEY, record);
    }
  } catch (e) {
    console.warn('Failed to save record to localStorage:', e);
  }
}


export function loadRecordFromStorage(): RecordMap | null {
  try {
    const stored = localStorage.getItem(RECORDS_STORAGE_KEY);
    if (stored) return JSON.parse(stored);
  } catch (e) {
    console.warn('Failed to load record from localStorage:', e);
  }
  return null;
}

export function saveRecordToStorage(record: RecordMap | null): void {
  try {
    if (record === null) {
      localStorage.removeItem(RECORDS_STORAGE_KEY);
    } else {
      localStorage.setItem(RECORDS_STORAGE_KEY, JSON.stringify(record));
    }
  } catch (e) {
    console.warn('Failed to save record to localStorage:', e);
  }
}

/**
 * JSON turns a Date into an ISO string, so a persisted deal or offer comes
 * back with `creationDate` / `modifiedDate` as strings. Revive those two
 * fields to Date on the way in; a value that does not parse stays as it was,
 * and the row formatter renders the em dash.
 */
function reviveDealDates(key: string, value: unknown): unknown {
  if (key === 'creationDate' || key === 'modifiedDate') {
    if (typeof value === 'string' && value.trim() !== '') {
      const date = new Date(value);
      if (!Number.isNaN(date.getTime())) return date;
    }
  }
  return value;
}

export function loadDealsFromStorage(): DealMap | null {
  try {
    const stored = localStorage.getItem(DEALS_STORAGE_KEY);
    if (stored) return JSON.parse(stored, reviveDealDates);
  } catch (e) {
    console.warn('Failed to load deals from localStorage:', e);
  }
  return null;
}

export function saveDealsToStorage(deals: DealMap | null): void {
  try {
    if (deals === null) {
      localStorage.removeItem(DEALS_STORAGE_KEY);
    } else {
      localStorage.setItem(DEALS_STORAGE_KEY, JSON.stringify(deals));
    }
  } catch (e) {
    console.warn('Failed to save deals to localStorage:', e);
  }
}

export function loadOffersFromStorage(): DealMap | null {
  try {
    const stored = localStorage.getItem(OFFERS_STORAGE_KEY);
    if (stored) return JSON.parse(stored, reviveDealDates);
  } catch (e) {
    console.warn('Failed to load offers from localStorage:', e);
  }
  return null;
}

export function saveOffersToStorage(deals: DealMap | null): void {
  try {
    if (deals === null) {
      localStorage.removeItem(OFFERS_STORAGE_KEY);
    } else {
      localStorage.setItem(OFFERS_STORAGE_KEY, JSON.stringify(deals));
    }
  } catch (e) {
    console.warn('Failed to save offers to localStorage:', e);
  }
}

export function loadPiecesFromStorage<T>(): T[] | null {
  try {
    const stored = localStorage.getItem(PIECES_STORAGE_KEY);
    if (stored) return JSON.parse(stored, (_k, v) =>
      typeof v === 'string' && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v
    );
  } catch (e) {
    console.warn('Failed to load pieces from localStorage:', e);
  }
  return null;
}

export function loadPetNamesFromStorage(): PetNameMap | null {
  try {
    const stored = localStorage.getItem(PET_NAMES_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      // Defensive: only accept a plain object of string values.
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as PetNameMap;
    }
  } catch (e) {
    console.warn('Failed to load pet names from localStorage:', e);
  }
  return null;
}

/**
 * Genesis ids whose page is still unpublished. Kept across remounts so an
 * admitted offer does not lose its Publish control before the proposal runs.
 */
export function loadUnpublished(): string[] | null {
  try {
    const stored = localStorage.getItem(UNPUBLISHED_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed)) {
        return parsed.filter((id): id is string => typeof id === 'string');
      }
    }
  } catch (e) {
    console.warn('Failed to load unpublished ids from localStorage:', e);
  }
  return null;
}

export function saveUnpublished(list: string[] | null): void {
  try {
    if (list === null) {
      localStorage.removeItem(UNPUBLISHED_STORAGE_KEY);
    } else {
      localStorage.setItem(UNPUBLISHED_STORAGE_KEY, JSON.stringify(list));
    }
  } catch (e) {
    console.warn('Failed to save unpublished ids to localStorage:', e);
  }
}

export function savePetNamesToStorage(names: PetNameMap | null): void {
  try {
    if (names === null) {
      localStorage.removeItem(PET_NAMES_STORAGE_KEY);
    } else {
      localStorage.setItem(PET_NAMES_STORAGE_KEY, JSON.stringify(names));
    }
  } catch (e) {
    console.warn('Failed to save pet names to localStorage:', e);
  }
}

export function savePiecesToStorage<T>(pieces: T[] | null): void {
  try {
    if (pieces === null) {
      localStorage.removeItem(PIECES_STORAGE_KEY);
    } else {
      localStorage.setItem(PIECES_STORAGE_KEY, JSON.stringify(pieces, (_k, v) =>
        typeof v === 'bigint' ? v.toString() + 'n' : v
      ));
    }
  } catch (e) {
    console.warn('Failed to save pieces to localStorage:', e);
  }
}