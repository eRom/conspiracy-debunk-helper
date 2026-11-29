/**
 * Transforme un titre d'article en nom de dossier : sans accents, minuscules,
 * tirets entre les mots. Un titre sans lettre ni chiffre donne une chaine vide.
 */
export function slugify(title: string): string {
  return title
    // NFD ne decompose pas les ligatures : on les developpe avant.
    .replace(/œ/g, "oe")
    .replace(/Œ/g, "oe")
    .replace(/æ/g, "ae")
    .replace(/Æ/g, "ae")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "-")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}
