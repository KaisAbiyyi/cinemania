"use client";

import { useGenres } from "@/feature/genre/hooks/useGenre";
import { cn, getPosterImageUrl } from "@/lib/utils";
import { Genre } from "@/types/genre";
import { Star } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { FC, HTMLAttributes } from "react";
import { Badge } from "../../../components/ui/badge";
import { CardDescription, CardHeader } from "../../../components/ui/card";

const releaseDateFormatter = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
});

function formatReleaseDate(releaseDate?: string): string {
    if (!releaseDate) return "Unknown";
    const parsed = new Date(releaseDate);
    if (Number.isNaN(parsed.getTime())) return "Unknown";
    return releaseDateFormatter.format(parsed);
}

interface MediaCardProps extends Omit<HTMLAttributes<HTMLDivElement>, "id"> {
    id: number;
    title: string;
    posterPath: string;
    rating: number;
    releaseDate: string;
    mediaType: "movie" | "tv";
    description?: string;
    genre_ids?: number[];
    layout?: "vertical" | "horizontal";
}

const MediaCard: FC<MediaCardProps> = ({
    id,
    title,
    posterPath,
    releaseDate,
    rating,
    mediaType,
    description,
    genre_ids = [],
    layout = "vertical",
    className,
    ...props
}) => {
    const needsGenres = layout === "vertical" && genre_ids.length > 0;
    const { data: genresData, isPending } = useGenres(mediaType, { enabled: needsGenres });

    const genres = needsGenres
        ? genresData?.filter((genre: Genre) => genre_ids.includes(genre.id)) || []
        : [];

    const formattedDate = formatReleaseDate(releaseDate);

    return (
        <article
            className={cn(
                "relative overflow-hidden rounded-lg transition-all duration-75 ease-in",
                layout === "horizontal"
                    ? "h-72 md:h-80 w-full"
                    : "flex flex-row w-full border border-secondary",
                className
            )}
            {...props}
        >
            {/* Poster */}
            <Image
                src={`${getPosterImageUrl(posterPath)}`}
                alt={title}
                width={layout === "vertical" ? 160 : 208}
                height={layout === "vertical" ? 240 : 320}
                loading="lazy"
                className={cn(
                    "object-cover",
                    layout === "horizontal" ? "w-full h-full" : "w-36 md:w-40"
                )}
            />

            {/* Overlay untuk vertical layout */}
            {layout === "horizontal" && (
                <div className="absolute inset-0 flex flex-col justify-between bg-gradient-to-t from-slate-950 to-transparent">
                    <CardHeader className="flex flex-row items-center justify-between p-3">
                        <Badge variant="secondary" className="flex gap-2 text-yellow-500">
                            <Star size={10} fill="currentColor" />
                            <span className="font-bold text-slate-950 dark:text-slate-50">{rating.toFixed(1)}</span>
                        </Badge>
                    </CardHeader>
                    <CardHeader className="p-3">
                        <h2 className="text-lg font-bold text-slate-200 whitespace-break-spaces">{title}</h2>
                        <CardDescription className="text-sm text-slate-400">
                            <time dateTime={releaseDate}>{formattedDate}</time>
                        </CardDescription>
                    </CardHeader>
                </div>
            )}

            {/* Konten untuk horizontal layout */}
            {layout === "vertical" && (
                <div className="flex flex-col flex-grow p-3">
                    <div className="flex flex-col gap-2 flex-wrap">
                        <h2 className="text-lg font-bold whitespace-break-spaces">{title}</h2>
                        <CardDescription className="text-xs">
                            <time dateTime={releaseDate}>{formattedDate}</time>
                        </CardDescription>
                    </div>

                    {/* Badge Rating */}
                    <Badge className="absolute top-2 right-2">{rating.toFixed(1)}</Badge>

                    {/* Genre List */}
                    <div className="z-10 flex gap-2 mt-1 flex-wrap">
                        {isPending
                            ? <span className="text-xs text-gray-500">Loading genres...</span>
                            : genres.map((genre: Genre) => (
                                <Link
                                    key={genre.id}
                                    href={`/genre/${genre.id}-${genre.name.toLowerCase().replace(/ /g, "-")}/${mediaType}`}
                                    className="text-sm font-bold text-slate-500 hover:text-slate-400"
                                >
                                    {genre.name}
                                </Link>
                            ))}
                    </div>

                    {/* Deskripsi */}
                    {description && <CardDescription className="mt-2">{description}</CardDescription>}
                </div>
            )}

            {/* Link ke Detail */}
            <Link
                href={`/${mediaType}/${id}-${title.toLowerCase().replace(/ /g, "-").replace(":", "")}`}
                className="absolute inset-0"
                aria-label={`View details for ${title}`}
            />
        </article>
    );
};

export default MediaCard;
