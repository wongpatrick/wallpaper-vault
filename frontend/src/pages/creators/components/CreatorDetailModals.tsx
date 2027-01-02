/**
 * @file
 * Module: Creator Detail Modals Component
 * Description: Mounts edit, merge, delete, and create-set dialog modals for CreatorDetail.
 */
import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getReadSetsApiSetsGetQueryKey } from '../../../api/generated/sets/sets';
import { CreatorEditModal } from '../CreatorEditModal';
import { CreatorMergeModal } from './CreatorMergeModal';
import { CreatorDeleteModal } from './CreatorDeleteModal';
import { CreateSetModal } from '../../../components/sets/CreateSetModal';
import type { CreatorWithSets } from '../../../api/model';
import type { PlatformType } from '../../../types/creator';
import type { useCreatorMutations } from '../hooks/useCreatorMutations';

export interface CreatorDetailModalsProps {
    creator: CreatorWithSets;
    mutations: ReturnType<typeof useCreatorMutations>;
    createModalOpened: boolean;
    setCreateModalOpened: (opened: boolean) => void;
    refetch: () => void;
}

export function CreatorDetailModals({
    creator,
    mutations,
    createModalOpened,
    setCreateModalOpened,
    refetch
}: CreatorDetailModalsProps) {
    const queryClient = useQueryClient();

    const initialData = useMemo(() => ({
        canonical_name: creator.canonical_name,
        type: creator.type || 'Creator',
        notes: creator.notes || '',
        aliases: creator.aliases || [],
        socials: creator.socials ? creator.socials.map(s => ({ platform: s.platform as PlatformType, url: s.url })) : []
    }), [creator.canonical_name, creator.type, creator.notes, creator.aliases, creator.socials]);

    return (
        <>
            {/* Edit Modal */}
            <CreatorEditModal 
                opened={mutations.isEditModalOpen} 
                onClose={() => mutations.setIsEditModalOpen(false)} 
                initialData={initialData}
                onSave={mutations.handleUpdate}
                loading={mutations.updateMutation.isPending}
            />

            {/* Merge Confirmation Modal */}
            <CreatorMergeModal 
                opened={mutations.mergePrompt.show}
                onClose={() => mutations.setMergePrompt({ show: false, targetId: null })}
                conflictingName={mutations.mergePrompt.conflictingName}
                creatorName={creator.canonical_name}
                onConfirm={mutations.handleMergeConfirm}
            />

            {/* Delete Confirmation Modal */}
            <CreatorDeleteModal 
                opened={mutations.isDeleteModalOpen}
                onClose={() => mutations.setIsDeleteModalOpen(false)}
                onConfirm={mutations.confirmDelete}
                loading={mutations.deleteMutation.isPending}
            />

            {/* Create Set Modal */}
            <CreateSetModal 
                opened={createModalOpened}
                onClose={() => setCreateModalOpened(false)}
                onSuccess={() => {
                    queryClient.invalidateQueries({ queryKey: getReadSetsApiSetsGetQueryKey() });
                    refetch();
                }}
                initialCreatorNames={[creator.canonical_name]}
            />
        </>
    );
}
