import Autoplay from 'embla-carousel-autoplay';
import { FC, useMemo } from "react";
import { Carousel, CarouselContent, CarouselItem } from "@/components/ui/carousel";
import HeroMiniCarouselImage from "./HeroMiniCarouselImage";
import { useHeroCarousel } from '../hooks/HeroCarouselProvider';

const DEFAULT_TMDB_POSTER_BASE = "https://image.tmdb.org/t/p";

interface HeroMiniCarouselProps {
    media: { id: number; poster_path?: string | null; backdrop_path?: string | null }[];
}

export function resolveMiniCarouselPosterUrl(
    posterPath?: string | null,
    baseUrl: string = process.env.NEXT_PUBLIC_TMDB_POSTER_URL || DEFAULT_TMDB_POSTER_BASE
): string {
    if (typeof posterPath !== "string" || posterPath.trim().length === 0) {
        return "/placeholder.jpg";
    }
    const trimmed = posterPath.trim();
    const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    return `${baseUrl}/w185${normalizedPath}`;
}

const HeroMiniCarousel: FC<HeroMiniCarouselProps> = ({ media }) => {
    const { activeIndex, setApi, handleItemClick, } = useHeroCarousel();
    const plugins = useMemo(() => [Autoplay({ delay: 10000, stopOnInteraction: true })], []);

    return (
        <Carousel
            className="w-full h-0 lg:w-1/3 lg:h-fit "
            setApi={setApi}
            opts={{ loop: true }}
            plugins={plugins}
        >
            <CarouselContent className="h-0 p-0 lg:p-2 lg:h-fit">
                {media.map((item, index) => (
                    <CarouselItem
                        key={item.id}
                        className={`basis-1/3 md:block h-0 md:h-fit cursor-pointer md:!w-20 ${activeIndex !== index ? "opacity-50" : "opacity-100"
                            }`}
                        onClick={() => handleItemClick(index)}
                    >
                        <HeroMiniCarouselImage
                            alt={`Poster for media with ID ${item.id}`}
                            className={`${activeIndex === index
                                    ? "transition-none outline-offset-2 outline-2 outline-primary"
                                    : ""
                                }`}
                            src={resolveMiniCarouselPosterUrl(item.poster_path)}
                        />
                    </CarouselItem>
                ))}
            </CarouselContent>
        </Carousel>
    );
};

export default HeroMiniCarousel;
