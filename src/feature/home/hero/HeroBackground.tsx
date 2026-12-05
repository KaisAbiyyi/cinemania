import Image from "next/image";
import { FC } from "react";
import { useHeroCarousel } from "../hooks/HeroCarouselProvider";

interface HeroBackgroundProps {
    movies: { backdrop_path: string; title?: string; name?: string }[];
}

const HeroBackground: FC<HeroBackgroundProps> = ({ movies }) => {
    const { activeIndex } = useHeroCarousel();
    const imgUrl = process.env.NEXT_PUBLIC_TMDB_POSTER_URL;
    const active = movies[activeIndex];

    const backdropPath = active.backdrop_path.startsWith("/") ? active.backdrop_path : `/${active.backdrop_path}`;

    return (
        <Image
            src={`${imgUrl}/w1280${backdropPath}`}
            alt={active.title ?? active.name ?? "Media Background"}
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
