import { cleanup, fireEvent, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PetStyleCard } from './FloatingBallPetSettings';
import { CODEX_PET_ATLAS, type PetPack } from '@/floating-ball/petAtlas';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

const pack: PetPack = {
    id: 'preview-pet',
    displayName: 'Preview Pet',
    spritesheetUrl: 'asset://preview-pet.webp',
    atlas: CODEX_PET_ATLAS,
};

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('desktop pet settings preview', () => {
    it('keeps selection and deletion independent for imported pets', async () => {
        const user = userEvent.setup();
        const onSelect = vi.fn();
        const onDelete = vi.fn();
        const props = { pack, onSelect, onDelete, removable: true };
        const view = render(<PetStyleCard {...props} active={false} />);
        const select = view.getByRole('button', { name: /Preview Pet/ });
        const remove = view.getByRole('button', { name: 'floatingBallPet.deletePackAria' });

        expect(select).toHaveAttribute('aria-pressed', 'false');
        await user.tab();
        await user.keyboard('{Enter}');
        expect(onSelect).toHaveBeenCalledTimes(1);
        expect(onDelete).not.toHaveBeenCalled();

        view.rerender(<PetStyleCard {...props} active />);
        expect(select).toHaveAttribute('aria-pressed', 'true');
        await user.tab();
        expect(remove).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(onDelete).toHaveBeenCalledTimes(1);
        expect(onSelect).toHaveBeenCalledTimes(1);

        view.rerender(<PetStyleCard {...props} active deleting />);
        expect(select).toBeDisabled();
        expect(remove).toBeDisabled();
    });

    it('is static by default and loops only while pointer or keyboard interaction is active', () => {
        const view = render(
            <PetStyleCard pack={pack} active={false} onSelect={vi.fn()} />,
        );
        const button = view.getByRole('button', { name: /Preview Pet/ });
        const sprite = view.getByRole('img', { name: 'Preview Pet' });

        expect(sprite).toHaveAttribute('data-pet-playback', 'static-first');
        fireEvent.mouseEnter(button);
        expect(sprite).toHaveAttribute('data-pet-playback', 'loop');
        fireEvent.mouseLeave(button);
        expect(sprite).toHaveAttribute('data-pet-playback', 'static-first');
        fireEvent.focus(button);
        expect(sprite).toHaveAttribute('data-pet-playback', 'loop');

        fireEvent.mouseEnter(button);
        fireEvent.blur(button);
        expect(sprite).toHaveAttribute('data-pet-playback', 'loop');

        fireEvent.focus(button);
        fireEvent.mouseLeave(button);
        expect(sprite).toHaveAttribute('data-pet-playback', 'loop');

        fireEvent.blur(button);
        expect(sprite).toHaveAttribute('data-pet-playback', 'static-first');
    });
});
