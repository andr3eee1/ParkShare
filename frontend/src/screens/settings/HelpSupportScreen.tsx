import React, { useEffect, useState } from 'react';
import { Linking, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { GlassPanel } from '../../components/GlassPanel';
import { Screen, ScreenHeader } from '../../components/Screen';
import { tokens } from '../../theme/tokens';
import { getApiUrl } from '../../api/config';
import { styles } from './HelpSupportScreen.styles';

type IconName = keyof typeof Ionicons.glyphMap;

type SupportChannels = {
  email: string;
  phone: string | null;
  hours: string | null;
  supportUrl: string;
};

// Used until (or if) the server's /support/channels answers. The live values come
// from the backend config, so they can change without an app release.
const DEFAULT_CHANNELS: SupportChannels = {
  email: 'support@park-share.ro',
  phone: null,
  hours: 'Luni – Vineri, 09:00 – 17:00',
  supportUrl: getApiUrl('/support'),
};

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export const HelpSupportScreen = () => {
  const [support, setSupport] = useState<SupportChannels>(DEFAULT_CHANNELS);

  useEffect(() => {
    let active = true;
    fetch(getApiUrl('/support/channels'))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data || !isNonEmptyString(data.email)) return;
        setSupport({
          email: data.email,
          phone: isNonEmptyString(data.phone) ? data.phone : null,
          hours: isNonEmptyString(data.hours) ? data.hours : null,
          supportUrl: isNonEmptyString(data.supportUrl) ? data.supportUrl : DEFAULT_CHANNELS.supportUrl,
        });
      })
      .catch(() => {
        // Offline or server unreachable: keep the defaults.
      });
    return () => {
      active = false;
    };
  }, []);

  const channels: { icon: IconName; label: string; value: string; href: string }[] = [
    { icon: 'help-buoy-outline', label: 'FAQ & Contact Form', value: 'Open the support page', href: support.supportUrl },
    { icon: 'mail-outline', label: 'Email Support', value: support.email, href: `mailto:${support.email}` },
    ...(support.phone
      ? [{ icon: 'call-outline' as IconName, label: 'Phone Support', value: support.phone, href: `tel:${support.phone.replace(/[^+\d]/g, '')}` }]
      : []),
  ];

  return (
    <Screen>
      <ScreenHeader title="Help & Support" subtitle="We're here to help" />

      {channels.map((channel) => (
        <TouchableOpacity
          key={channel.label}
          activeOpacity={0.8}
          accessibilityRole="link"
          accessibilityLabel={`${channel.label}: ${channel.value}`}
          onPress={() => Linking.openURL(channel.href).catch(() => {})}
        >
          <GlassPanel style={styles.card} borderRadius={18} intensity={40} overlayColor={tokens.colors.panelSurface}>
            <View style={styles.iconContainer}>
              <Ionicons name={channel.icon} size={24} color={tokens.colors.emerald} />
            </View>
            <View style={styles.textContainer}>
              <Text style={styles.label}>{channel.label}</Text>
              <Text style={styles.valueText}>{channel.value}</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={tokens.colors.secondaryText} />
          </GlassPanel>
        </TouchableOpacity>
      ))}

      {support.hours ? <Text style={styles.footerText}>Program: {support.hours}</Text> : null}
    </Screen>
  );
};
