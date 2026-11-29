/**
 * Numéro de dépôt exploitable : alphanumérique, 4 à 64 caractères (jamais de `|` qui corromprait le tableau de DEPOT.md).
 * Module sans dépendance : le serveur et le navigateur appliquent la même règle.
 */
export const DEPOT_ID_PATTERN = /^[A-Za-z0-9]{4,64}$/;
