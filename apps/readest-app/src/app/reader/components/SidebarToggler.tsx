import React from 'react';
import { TbLayoutSidebar, TbLayoutSidebarFilled } from 'react-icons/tb';

import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useTranslation } from '@/hooks/useTranslation';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import Button from '@/components/Button';
import { dismissBookHud } from '../utils/hud';

interface SidebarTogglerProps {
  bookKey: string;
}

const SidebarToggler: React.FC<SidebarTogglerProps> = ({ bookKey }) => {
  const _ = useTranslation();
  const dismissHud = useReaderStore((s) => s.dismissHud);
  const setHoveredBookKey = useReaderStore((s) => s.setHoveredBookKey);
  const sideBarBookKey = useSidebarStore((s) => s.sideBarBookKey);
  const isSideBarVisible = useSidebarStore((s) => s.isSideBarVisible);
  const setSideBarBookKey = useSidebarStore((s) => s.setSideBarBookKey);
  const toggleSideBar = useSidebarStore((s) => s.toggleSideBar);
  const handleToggleSidebar = () => {
    if (isVoiceAppLocal()) {
      dismissBookHud(bookKey, dismissHud, setHoveredBookKey);
    }
    if (sideBarBookKey === bookKey) {
      toggleSideBar();
    } else {
      setSideBarBookKey(bookKey);
      if (!isSideBarVisible) toggleSideBar();
    }
  };
  return (
    <Button
      icon={
        sideBarBookKey === bookKey && isSideBarVisible ? (
          <TbLayoutSidebarFilled className='text-base-content' />
        ) : (
          <TbLayoutSidebar className='text-base-content' />
        )
      }
      onClick={handleToggleSidebar}
      label={_('Toggle Sidebar')}
    />
  );
};

export default SidebarToggler;
