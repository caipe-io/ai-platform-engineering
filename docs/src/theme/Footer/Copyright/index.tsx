import React from 'react';
import FooterCopyright from '@theme-original/Footer/Copyright';
import type {Props} from '@theme/Footer/Copyright';
import SiteAnalytics from '../../../components/SiteAnalytics';

export default function FooterCopyrightWrapper(props: Props) {
  return (
    <>
      <FooterCopyright {...props} />
      <SiteAnalytics />
    </>
  );
}
