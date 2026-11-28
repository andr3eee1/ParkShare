import React, { useState, useContext } from 'react';
import { View, Text, TouchableOpacity, TextInput, ActivityIndicator, Platform, Image } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { tokens } from '../../theme/tokens';
import { AuthContext } from '../../context/AuthContext';
import { apiClient } from '../../api/client';
import { getApiUrl } from '../../api/config';
import * as ImagePicker from 'expo-image-picker';
import { GlassPanel } from '../../components/GlassPanel';
import { Screen, ScreenHeader } from '../../components/Screen';
import { styles } from './PersonalInformationScreen.styles';

export const PersonalInformationScreen = () => {
  const { user, updateUser } = useContext(AuthContext);

  const [firstName, setFirstName] = useState(user?.firstName || '');
  const [lastName, setLastName] = useState(user?.lastName || '');
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl || '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  const [uploadingAvatar, setUploadingAvatar] = useState(false);

  const pickImage = async () => {
    let result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.5,
    });

    if (!result.canceled) {
      await uploadImage(result.assets[0]);
    }
  };

  const uploadImage = async (asset: ImagePicker.ImagePickerAsset) => {
    setUploadingAvatar(true);
    setError('');

    try {
      const uri = asset.uri;
      const filename = asset.fileName || uri.split('/').pop() || 'avatar.jpg';
      const ext = /\.(\w+)$/.exec(filename)?.[1]?.toLowerCase();
      // The server accepts JPEG, PNG and WebP and re-encodes the image itself.
      const type = asset.mimeType || (ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg');

      const formData = new FormData();
      if (Platform.OS === 'web') {
        const response = await fetch(uri);
        const blob = await response.blob();
        formData.append('avatar', blob, filename);
      } else {
        formData.append('avatar', { uri, name: filename, type } as any);
      }

      const res = await apiClient.post('/auth/upload-avatar', formData, {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      });

      // The server saves the new avatar on the profile and removes the old one.
      setAvatarUrl(res.data.url);
      await updateUser(res.data.user);
      setSuccess(true);
      setTimeout(() => setSuccess(false), 3000);
    } catch (err: any) {
      setError(err.response?.data?.error || err.message || 'Upload failed');
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleSave = async () => {
    if (!firstName || !lastName) {
      setError('First and last name are required.');
      return;
    }

    setLoading(true);
    setError('');
    setSuccess(false);

    try {
      const res = await apiClient.put('/auth/profile', { firstName, lastName });
      await updateUser(res.data.user);
      setSuccess(true);

      setTimeout(() => setSuccess(false), 3000);
    } catch (err: any) {
      if (err.response?.data?.error) {
        const errorData = err.response.data.error;
        if (Array.isArray(errorData)) {
          setError(errorData.map((e: any) => e.message).join(', '));
        } else {
          setError(errorData);
        }
      } else {
        setError(err.message || 'Failed to update profile');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <Screen keyboardAvoiding>
      <ScreenHeader title="Personal Information" subtitle="Your name, photo, and contact" />

      {error ? (
        <View style={styles.errorBox}>
          <Ionicons name="warning" size={20} color="#991B1B" />
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {success ? (
        <View style={styles.successBox}>
          <Ionicons name="checkmark-circle" size={20} color="#047857" />
          <Text style={styles.successText}>Profile updated successfully!</Text>
        </View>
      ) : null}

      <View style={styles.avatarBlock}>
        <View style={styles.avatarCircle}>
          {avatarUrl ? (
            <Image source={{ uri: avatarUrl?.startsWith('http') ? avatarUrl : getApiUrl(avatarUrl) }} style={styles.avatarImage} />
          ) : (
            <Text style={styles.avatarText}>
              {user?.firstName?.charAt(0)}
              {user?.lastName?.charAt(0)}
            </Text>
          )}
        </View>
        <TouchableOpacity onPress={pickImage} disabled={uploadingAvatar} style={styles.changePhotoButton}>
          {uploadingAvatar ? (
            <ActivityIndicator size="small" color={tokens.colors.primaryText} />
          ) : (
            <Text style={styles.changePhotoText}>Change Photo</Text>
          )}
        </TouchableOpacity>
      </View>

      <GlassPanel style={styles.card} borderRadius={18} intensity={40} overlayColor={tokens.colors.panelSurface}>
        <View style={styles.formGroup}>
          <Text style={styles.label}>First name</Text>
          <TextInput
            style={styles.input}
            value={firstName}
            onChangeText={setFirstName}
            placeholder="Jane"
            placeholderTextColor={tokens.colors.secondaryText}
          />
        </View>

        <View style={styles.formGroup}>
          <Text style={styles.label}>Last name</Text>
          <TextInput
            style={styles.input}
            value={lastName}
            onChangeText={setLastName}
            placeholder="Doe"
            placeholderTextColor={tokens.colors.secondaryText}
          />
        </View>

        <View style={[styles.formGroup, styles.lastGroup]}>
          <Text style={styles.label}>Email address</Text>
          <TextInput style={[styles.input, styles.disabledInput]} value={user?.email || ''} editable={false} />
          <Text style={styles.helperText}>Email address cannot be changed currently.</Text>
        </View>
      </GlassPanel>

      <TouchableOpacity style={styles.button} onPress={handleSave} disabled={loading}>
        {loading ? (
          <ActivityIndicator color={tokens.colors.white} />
        ) : (
          <Text style={styles.buttonText}>Save Changes</Text>
        )}
      </TouchableOpacity>
    </Screen>
  );
};
