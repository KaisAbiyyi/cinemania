import Image from "next/image";
import { FC } from "react";
import { useHeroCarousel } from "../hooks/HeroCarouselProvider";

const DEFAULT_TMDB_POSTER_BASE = "https://image.tmdb.org/t/p";

interface HeroBackgroundProps {
    movies: {
        backdrop_path?: string | null;
        poster_path?: string | null;
        title?: string;
        name?: string;
    }[];
}

export function resolveHeroBackdropUrl(
    movie?: { backdrop_path?: string | null; poster_path?: string | null } | null,
    baseUrl: string = process.env.NEXT_PUBLIC_TMDB_POSTER_URL || DEFAULT_TMDB_POSTER_BASE
): string {
    const rawPath = movie?.backdrop_path || movie?.poster_path;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
        return "/placeholder.jpg";
    }
    const trimmed = rawPath.trim();
    const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    return `${baseUrl}/w1280${normalizedPath}`;
}

const HeroBackground: FC<HeroBackgroundProps> = ({ movies }) => {
    const { activeIndex } = useHeroCarousel();
    const active = movies[activeIndex] ?? movies[0];
    const src = resolveHeroBackdropUrl(active);

    return (
        <Image
            src={src}
            alt={active?.title ?? active?.name ?? "Media Background"}
            width={1280}
            height={700}
            sizes="100vw"
            priority
            fetchPriority="high"
            className="h-[50vh] md:h-[700px] w-full object-cover"
        />
    );
};

export default HeroBackground;
