export type ImgurSize = "m" | "l" | "h";

export function imgurImage(url: string | null | undefined, size: ImgurSize = "l") {
  if (!url) return url ?? "";
  const match = url.match(/^(https?:\/\/i\.imgur\.com\/)([A-Za-z0-9]+)(\.[A-Za-z]+)(\?.*)?$/);
  if (!match) return url;
  const [, base, id, ext, query = ""] = match;
  // Les IDs Imgur d'origine font 5 ou 7 caractères : sinon, une lettre de taille est déjà présente
  if (id.length !== 5 && id.length !== 7) return url;
  return `${base}${id}${size}${ext}${query}`;
}