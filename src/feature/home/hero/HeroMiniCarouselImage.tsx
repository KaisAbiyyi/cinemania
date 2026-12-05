import Image from "next/image";
import { cn } from "@/lib/utils";
import { FC } from "react";

interface HeroMiniCarouselImageProps {
    src: string;
    className?: string;
    alt?: string;
}

const HeroMiniCarouselImage: FC<HeroMiniCarouselImageProps> = ({
    src,
    className,
    alt = "",
}) => {
    return (
        <Image
            src={src}
            alt={alt}
            width={80}
            height={120}
            sizes="80px"
            loading="lazy"
            className={cn(
                "rounded-md h-10 md:h-fit md:w-fit w-full object-cover",
                className
            )}
        />
    );
};

export default HeroMiniCarouselImage;
