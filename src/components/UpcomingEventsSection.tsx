// @ts-nocheck
"use client";

import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/LocaleContext";
import { getLocalizedEventText } from "@/lib/eventLocalization";
import { imgurImage } from "@/lib/imgur";
import { useState, useEffect } from "react";

function formatEventDate(dateStr, locale) {
  const date = new Date(dateStr + "T00:00:00");
  const formatter = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "fr-FR", {
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
  });
  return formatter.format(date);
}

export default function UpcomingEventsSection({ events = [] }) {
  const { locale } = useLocale();

  const [currentEventIndex, setCurrentEventIndex] = useState(0);
  const [isFading, setIsFading] = useState(false);

  useEffect(() => {
    if (!events || events.length <= 1) return;

    let fadeTimeout;
    const interval = setInterval(() => {
      setIsFading(true);
      fadeTimeout = setTimeout(() => {
        setCurrentEventIndex((prevIndex) =>
          prevIndex === events.length - 1 ? 0 : prevIndex + 1
        );
        setIsFading(false);
      }, 500);
    }, 10000);

    return () => {
      clearInterval(interval);
      clearTimeout(fadeTimeout);
    };
  }, [events?.length]);

  // Si `events` est vide ou undefined, ne rien afficher
  // (placé après les hooks pour respecter les règles des hooks React)
  if (!events || events.length === 0) {
    return null;
  }

  const currentEvent = events[currentEventIndex] ?? events[0];
  const title = getLocalizedEventText(currentEvent, "title", locale);
  const shortDescription = getLocalizedEventText(currentEvent, "shortDescription", locale);

  // 220 px desktop, pleine largeur mobile : 640 px couvre le Retina
  const srcM = imgurImage(currentEvent.image, "m");
  const srcL = imgurImage(currentEvent.image, "l");
  const srcH = imgurImage(currentEvent.image, "h");

  return (
    <section>
      <div className="flex items-center justify-between gap-3 mb-4">
        <h2 className="text-3xl font-bold text-foreground">
          {locale === "en" ? "Events" : "Événements"}
        </h2>

        <Button
          variant="outline"
          size="sm"
          asChild
          className="tag-pill tag-pill-sm group flex items-center gap-2 px-4 py-2 uppercase text-[10px] tracking-[0.22em] font-semibold transition-all duration-200 hover:bg-primary hover:text-white border-primary text-primary"
        >
          <Link href="/events" className="flex items-center gap-2">
            <span className="relative">
              {locale === "en" ? "See all" : "Voir tout"}
            </span>
            <ArrowRight className="h-3.5 w-3.5 transition-transform duration-200 group-hover:translate-x-1" />
          </Link>
        </Button>
      </div>

      {/* Carrousel — empilé sur mobile, affiche à gauche + texte à droite dès `sm` */}
      <div className="relative">
        <div
          className={`flex flex-col sm:flex-row gap-4 transition-opacity duration-500 ${
            isFading ? "opacity-0" : "opacity-100"
          }`}
        >
          {/* Image */}
          {currentEvent.image && (
            <Link
              href={`/events/${currentEvent.slug}`}
              className="block w-full sm:w-[220px] shrink-0"
            >
              <img
                src={srcL}
                srcSet={`${srcM} 320w, ${srcL} 640w, ${srcH} 1024w`}
                sizes="(max-width: 640px) 100vw, 220px"
                alt={title}
                className="w-full h-auto object-contain rounded-lg"
              />
            </Link>
          )}

          {/* Infos */}
          <div className="flex-1 min-w-0 flex flex-col">
            <p className="text-xs uppercase tracking-wide text-foreground/70 mb-1">
              {formatEventDate(currentEvent.date, locale)}
              {currentEvent.time ? ` \u00b7 ${currentEvent.time}` : ""}
            </p>
            <Link href={`/events/${currentEvent.slug}`}>
              <h3 className="text-xl font-bold mb-2 text-foreground hover:underline">
                {title}
              </h3>
            </Link>
            <p className="text-sm text-foreground/80 mb-3 line-clamp-3">{shortDescription}</p>

            {/* Tags */}
            {currentEvent.tags && currentEvent.tags.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {currentEvent.tags.map((tag, index) => (
                  <span
                    key={index}
                    className="px-3 py-1 bg-primary/20 text-primary rounded-full text-xs"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}