import { useQuery } from "@tanstack/react-query";
import apiClient from "../../../services/apiClient";

/**
 * Custom Hook for fetching genres via API Route (Axios version)
 */
export const useGenres = (type: "movie" | "tv", options?: { enabled?: boolean }) => {
    return useQuery({
        queryKey: ["genres", type],
        enabled: (options?.enabled ?? true) && (type === "movie" || type === "tv"),
        staleTime: 24 * 60 * 60 * 1000,
        queryFn: async () => {
            const { data } = await apiClient.get(`/genres`, { params: { type } });
            return data;
        },
    });
};
