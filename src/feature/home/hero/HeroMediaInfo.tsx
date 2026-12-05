import { FC } from "react";
import { Star, Plus } from "lucide-react";
import Link from "next/link";
import { Button, buttonVariants } from "@/components/ui/button";
import { useHeroCarousel } from "../hooks/HeroCarouselProvider";
import { useMediaDetails } from "@/feature/media/hooks/useMediaDetails";
import { Genre } from "@/types/genre";

interface HeroMediaInfoProps {
    media: {
        id: number;
        media_type?: "movie" | "tv";
        title?: string;
        original_title?: string;
        name?: string;
        vote_average?: number;
    }[];
}

const HeroMediaInfo: FC<HeroMediaInfoProps> = ({ media }) => {
    const { activeIndex } = useHeroCarousel();
    const activeMedia = media[activeIndex];
    const mediaType = activeMedia.media_type ?? "movie";

    const { data } = useMediaDetails({
        id: activeMedia.id,
        mediaType,
    });

    const movieDetail = data ?? activeMedia;
    const displayTitle = movieDetail.title ?? movieDetail.original_title ?? movieDetail.name ?? "Featured Title";
    const voteAverage = movieDetail.vote_average ?? activeMedia.vote_average;
    const genres: Genre[] = data?.genres ?? [];

    return (
        <div className="flex flex-col justify-end w-full gap-3 md:gap-4 lg:gap-6 lg:w-2/3">
            <h3 className="text-xs font-thin transition-all duration-300 ease-in md:text-sm lg:text-base text-slate-50">DAILY TRENDING</h3>
            <h1 className="text-2xl font-bold transition-all duration-300 ease-in md:text-3xl lg:text-4xl text-primary-foreground">
                {displayTitle}
            </h1>
            <div className="flex min-h-6 gap-4 lg:items-center">
                <span className="flex items-center gap-2 text-sm font-bold text-slate-50">
                    <Star fill="currentColor" size={14} />
                    {voteAverage ? voteAverage.toFixed(1) : "N/A"}
                </span>
                {genres.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                        {genres.map((genre: Genre) => (
                            <Link
                                href={`/genre/${genre.id}-${genre.name.toLowerCase().replace(/ /g, "-")}/${data?.media_type ?? mediaType}`}
                                className="text-sm font-bold md:text-base text-slate-400 hover:text-slate-100"
                                key={genre.id}
                            >
                                {genre.name}
                            </Link>
                        ))}
                    </div>
                )}
            </div>
            <div className="flex gap-4">
                <Link
                    href={`/${mediaType}/${movieDetail.id}-${displayTitle
                        .toLowerCase()
                        .replace(/ /g, "-")
                        .replace(":", "")}`}
                    className={buttonVariants({ className: "shadow-lg !rounded-full" })}
                >
                    View Details
                </Link>
                <Button variant="secondary" className="rounded-full" aria-label="Save title">
                    <Plus />
                </Button>
            </div>
        </div>
    );
};

export default HeroMediaInfo;
