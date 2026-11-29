function cleanAiText(text) {
    if (!text || typeof text !== 'string') return '';

    return text
        // literal "\n" sequences -> real line breaks
        .replace(/\\n/g, '\n')

        // <br> inside table rows -> "; " (a line break would split the row)
        .replace(/^\s*\|.*\|\s*$/gm, row => row.replace(/<br\s*\/?>/gi, '; '))

        // remaining <br>, <br/>, <br /> -> real line break
        .replace(/<br\s*\/?>/gi, '\n')

        // other simple HTML tags and entities
        .replace(/<\/?(p|b|i|u|strong|em|ul|ol|li|div|span|h[1-6])(\s[^>]*)?>/gi, '')
        .replace(/&nbsp;/gi, ' ')

        // code fences: remove the ``` lines, keep the code
        .replace(/^```[a-z]*\s*$/gim, '')

        // table separator rows like |---|---|
        .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, '')

        // table rows: "| a | b |" -> "a — b"
        .replace(/^\s*\|(.+)\|\s*$/gm, (_, row) =>
            row
                .split('|')
                .map(cell => cell.trim())
                .filter(Boolean)
                .join(' — ')
        )

        // horizontal rules (---, ***, ___)
        .replace(/^\s*([-*_]\s*){3,}$/gm, '')

        // headings: "## Title" -> "Title"
        .replace(/^#{1,6}\s*/gm, '')

        // bold / italic / inline code
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/\*(.+?)\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')

        // bullets: "- item" or "* item" -> "• item"
        .replace(/^\s*[-*]\s+/gm, '• ')

        // blockquotes
        .replace(/^\s*>\s?/gm, '')

        // leftover stray pipes
        .replace(/\s*\|\s*/g, ' ')

        // collapse extra blank lines
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

module.exports = { cleanAiText };