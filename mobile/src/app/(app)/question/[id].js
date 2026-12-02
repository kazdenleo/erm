import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { questionsApi } from '../../../api/erp';
import { errorMessage } from '../../../api/client';
import { Banner, Button, Loading } from '../../../ui/components';
import { colors, marketplaceColors, marketplaceLabels } from '../../../ui/theme';

export default function QuestionAnswerScreen() {
  const { id } = useLocalSearchParams();
  const qid = String(id || '');
  const [item, setItem] = useState(null);
  const [error, setError] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    questionsApi.getOne(qid).then(
      (data) => {
        setItem(data);
        setError(null);
      },
      (e) => setError(errorMessage(e, 'Не удалось открыть вопрос'))
    );
  }, [qid]);

  const send = async () => {
    const answer = text.trim();
    if (!answer) {
      setError('Введите текст ответа');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await questionsApi.answer(qid, answer);
      router.back();
    } catch (e) {
      setError(errorMessage(e, 'Не удалось отправить ответ'));
      setBusy(false);
    }
  };

  if (!item && !error) return <Loading text="Открываем вопрос…" />;

  const mp = String(item?.marketplace || '');

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Banner text={error} onClose={() => setError(null)} />
      {item ? (
        <>
          <View style={[styles.badge, { backgroundColor: marketplaceColors[mp] || colors.muted }]}>
            <Text style={styles.badgeText}>{marketplaceLabels[mp] || mp}</Text>
          </View>
          <Text style={styles.title}>{item.subject || item.skuOrOffer || 'Вопрос'}</Text>
          {item.buyerName ? <Text style={styles.muted}>{item.buyerName}</Text> : null}
          <Text style={styles.body}>{item.body || 'Текст вопроса пуст'}</Text>
          <Text style={styles.label}>Ответ</Text>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder="Напишите ответ покупателю"
            placeholderTextColor={colors.muted}
            multiline
            style={styles.input}
          />
          <Button title="Отправить ответ" onPress={send} loading={busy} disabled={!text.trim()} />
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  badge: { alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  badgeText: { color: '#fff', fontSize: 12, fontWeight: '700' },
  title: { fontSize: 18, fontWeight: '700', color: colors.text },
  muted: { fontSize: 14, color: colors.muted },
  body: { fontSize: 16, color: colors.text, lineHeight: 22 },
  label: { fontSize: 15, fontWeight: '700', color: colors.text, marginTop: 4 },
  input: {
    minHeight: 120,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    padding: 12,
    fontSize: 16,
    color: colors.text,
    backgroundColor: colors.card,
    textAlignVertical: 'top',
  },
});
