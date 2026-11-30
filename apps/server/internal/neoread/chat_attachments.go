package neoread

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	maxChatPDFBytes  = 20 << 20
	maxChatTextBytes = 512 << 10
	maxChatTextChars = 32_000
	maxChatPDFChars  = 60_000
	maxChatPDFPages  = 30
	maxChatFileChars = 80_000
	maxChatFiles     = 4
	maxChatImages    = 4
)

var chatAttachmentID = regexp.MustCompile("^c[ifp]-[a-f0-9]{32}$")

func chatAttachmentKind(id string) string {
	if !chatAttachmentID.MatchString(id) {
		return ""
	}
	switch id[1] {
	case 'i':
		return "image"
	case 'f':
		return "text"
	default:
		return "pdf"
	}
}

type chatAttachment struct {
	ImageAttachment
	text, hash string
}

type chatAttachmentPreview struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Name           string `json:"name"`
	Text           string `json:"text"`
	Pages          int    `json:"pages"`
	ExtractedPages int    `json:"extractedPages"`
	Truncated      bool   `json:"truncated"`
	CharCount      int    `json:"charCount"`
}

func (s *Store) chatAttachment(documentID, attachmentID string) (chatAttachment, error) {
	a := chatAttachment{ImageAttachment: ImageAttachment{ID: attachmentID}}
	err := s.DB.QueryRow(`SELECT kind,name,mime_type,sha256,size_bytes,pages,extracted_pages,truncated,char_count,extracted_text
		FROM chat_attachments WHERE document_id=? AND id=?`, documentID, attachmentID).
		Scan(&a.Kind, &a.Name, &a.MimeType, &a.hash, &a.SizeBytes, &a.Page, &a.ExtractedPages, &a.Truncated, &a.CharCount, &a.text)
	a.Label = map[string]string{"image": "upload", "text": "file", "pdf": "pdf"}[a.Kind]
	return a, err
}

func chatUploadName(name string) string {
	name = filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf) {
			return -1
		}
		return r
	}, name))
	if name == "" || name == "." || name == ".." || name == "/" {
		return "附件"
	}
	return string([]rune(name)[:min(160, utf8.RuneCountInString(name))])
}

func supportedChatText(ext string) bool {
	switch ext {
	case ".txt", ".md", ".markdown", ".tex", ".bib", ".csv", ".tsv", ".json", ".yaml", ".yml", ".xml", ".html",
		".css", ".js", ".jsx", ".ts", ".tsx", ".py", ".go", ".rs", ".java", ".c", ".cc", ".cpp", ".h", ".hpp",
		".sh", ".sql", ".log", ".toml", ".ini", ".r", ".m":
		return true
	}
	return false
}

func (s *Server) uploadChatAttachment(w http.ResponseWriter, r *http.Request) {
	doc := r.PathValue("id")
	if !s.activeAttachmentDocument(w, doc) {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxChatPDFBytes+(64<<10))
	form, err := r.MultipartReader()
	if err != nil {
		fail(w, 400, "请上传一个文件")
		return
	}
	part, err := form.NextPart()
	if err != nil || part.FormName() != "file" || part.FileName() == "" {
		fail(w, 400, "请上传一个文件")
		return
	}
	reject := func(status int, code, message string) {
		s.diagnosticEvent(slog.LevelWarn, "chat.attachment.upload_failed", "requestId", requestID(r.Context()), "errorCode", code, "status", status)
		fail(w, status, message)
	}
	temp, err := os.CreateTemp(filepath.Join(s.Store.Root, "attachments"), ".chat-upload-*")
	if err != nil {
		reject(500, "storage", "无法保存聊天附件")
		return
	}
	defer os.Remove(temp.Name())
	defer temp.Close()
	digest := sha256.New()
	size, err := io.Copy(io.MultiWriter(temp, digest), io.LimitReader(part, maxChatPDFBytes+1))
	var sizeError *http.MaxBytesError
	var diskError *os.PathError
	switch {
	case size > maxChatPDFBytes || errors.As(err, &sizeError):
		reject(413, "size", "附件不能超过 20 MiB")
		return
	case errors.As(err, &diskError):
		reject(500, "storage", "无法保存聊天附件")
		return
	case err != nil || r.Context().Err() != nil:
		reject(400, "interrupted", "附件上传未完成")
		return
	case size == 0:
		reject(400, "empty", "附件没有内容")
		return
	}
	if _, err = form.NextPart(); !errors.Is(err, io.EOF) {
		if errors.As(err, &sizeError) {
			reject(413, "size", "附件不能超过 20 MiB")
		} else {
			reject(400, "multipart", "每次请求只能上传一个文件")
		}
		return
	}

	var header [512]byte
	n, _ := temp.ReadAt(header[:], 0)
	detected, _, _ := mime.ParseMediaType(http.DetectContentType(header[:n]))
	provided, _, _ := mime.ParseMediaType(part.Header.Get("Content-Type"))
	ext := strings.ToLower(filepath.Ext(part.FileName()))
	a := chatAttachment{ImageAttachment: ImageAttachment{Name: chatUploadName(part.FileName()), SizeBytes: size}}
	switch {
	case slices.Contains([]string{"image/png", "image/jpeg", "image/webp", "image/gif"}, detected):
		if size > maxNoteImageBytes {
			reject(413, "size", "图片不能超过 10 MiB")
			return
		}
		format, err := validateNoteImage(temp, size)
		if err != nil {
			message := "图片损坏或内容不完整"
			if errors.Is(err, errNoteImageBounds) {
				message = "图片尺寸或动画帧数超过限制"
			} else if errors.Is(err, errNoteImageMotion) {
				message = "动画图片只支持 GIF 格式"
			}
			reject(422, "invalid_image", message)
			return
		}
		a.ID, a.Kind, a.Label, a.MimeType = "ci-"+id(), "image", "upload", noteImageContentType(format)
		a.hash = hex.EncodeToString(digest.Sum(nil))
		if err := temp.Sync(); err != nil {
			reject(500, "storage", "无法保存聊天附件")
			return
		}
	case bytes.HasPrefix(header[:n], []byte("%PDF-")):
		if err := temp.Close(); err != nil {
			reject(500, "storage", "无法保存聊天附件")
			return
		}
		pdf, err := extractChatPDF(r.Context(), s.Store.Root, temp.Name())
		switch {
		case errors.Is(err, errChatPDFNoText):
			reject(422, "pdf_no_text", "该 PDF 的前 30 页没有可提取文字（可能是扫描件），可以截图后粘贴图片提问")
		case errors.Is(err, context.DeadlineExceeded):
			reject(422, "pdf_timeout", "提取 PDF 文字超时，请试试页数更少的 PDF")
		case errors.Is(err, errChatPDFWorker):
			reject(503, "pdf_worker_unavailable", "本地 PDF 文字提取程序尚未就绪，请重新构建或安装 NeoRead")
		case errors.Is(err, context.Canceled):
			reject(400, "interrupted", "附件上传已取消")
		case err != nil:
			reject(422, "pdf_unreadable", "无法提取 PDF 文字，请检查文件是否损坏或加密")
		}
		if err != nil {
			return
		}
		a.ID, a.Kind, a.Label, a.MimeType = "cp-"+id(), "pdf", "pdf", "application/pdf"
		a.text, a.Page, a.ExtractedPages, a.Truncated = pdf.Text, pdf.Pages, pdf.ExtractedPages, pdf.Truncated
	case supportedChatText(ext) ||
		(ext == "" && detected == "text/plain" && (provided == "" || provided == "application/octet-stream" || strings.HasPrefix(provided, "text/") || provided == "application/json")):
		if size > maxChatTextBytes {
			reject(413, "size", "文本或代码文件不能超过 512 KiB")
			return
		}
		data, err := io.ReadAll(io.NewSectionReader(temp, 0, size))
		if err != nil {
			reject(500, "storage", "无法读取聊天附件")
			return
		}
		if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
			reject(422, "invalid_text", "文本或代码文件必须使用 UTF-8 编码")
			return
		}
		text := strings.TrimPrefix(string(data), "\ufeff")
		text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
		if strings.TrimSpace(text) == "" {
			reject(422, "empty_text", "文本附件没有可读取的内容")
			return
		}
		chars := []rune(text)
		a.Truncated = len(chars) > maxChatTextChars
		a.text = string(chars[:min(maxChatTextChars, len(chars))])
		a.ID, a.Kind, a.Label, a.MimeType = "cf-"+id(), "text", "file", "text/plain"
	default:
		reject(415, "format", "暂不支持该文件格式，请选择 PNG、JPEG、WebP、GIF、PDF 或常见文本与代码文件")
		return
	}

	if a.Kind != "pdf" {
		if err := temp.Close(); err != nil {
			reject(500, "storage", "无法保存聊天附件")
			return
		}
	}
	a.CharCount = utf8.RuneCountInString(a.text)
	s.importMu.Lock()
	defer s.importMu.Unlock()
	if r.Context().Err() != nil {
		return
	}
	if !s.activeAttachmentDocument(w, doc) {
		return
	}
	if a.hash != "" {
		defer s.Store.cleanupAttachmentFile(a.hash)
		if err := s.Store.publishAttachmentBlob(temp.Name(), a.hash, size); err != nil {
			reject(500, "storage", "无法保存聊天附件")
			return
		}
	}
	_, err = s.Store.DB.ExecContext(r.Context(), `INSERT INTO chat_attachments
		(id,document_id,kind,name,mime_type,sha256,size_bytes,pages,extracted_pages,truncated,char_count,extracted_text,created_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		a.ID, doc, a.Kind, a.Name, a.MimeType, a.hash, size, a.Page, a.ExtractedPages, a.Truncated, a.CharCount, a.text, now())
	if err != nil {
		reject(500, "storage", "无法保存聊天附件")
		return
	}
	s.diagnosticEvent(slog.LevelInfo, "chat.attachment.uploaded", "requestId", requestID(r.Context()), "kind", a.Kind, "sizeBytes", size, "pages", a.ExtractedPages, "truncated", a.Truncated)
	respond(w, 201, a.ImageAttachment)
}

func (s *Server) getChatAttachment(w http.ResponseWriter, r *http.Request) {
	s.serveChatAttachment(w, r, r.PathValue("id"), r.PathValue("attachment"))
}

func (s *Server) serveChatAttachment(w http.ResponseWriter, r *http.Request, documentID, attachmentID string) {
	if !s.activeAttachmentDocument(w, documentID) {
		return
	}
	a, err := s.Store.chatAttachment(documentID, attachmentID)
	if err != nil {
		fail(w, 404, "聊天附件不存在")
		return
	}
	if a.Kind != "image" {
		w.Header().Set("Cache-Control", "private, no-store")
		respond(w, 200, chatAttachmentPreview{a.ID, a.Kind, a.Name, a.text, a.Page, a.ExtractedPages, a.Truncated, a.CharCount})
		return
	}
	file, err := s.Store.openAttachmentBlob(a.hash)
	if err != nil {
		fail(w, 404, "聊天图片不可读取")
		return
	}
	defer s.closeAttachmentBlob(file)
	w.Header().Set("Content-Type", a.MimeType)
	w.Header().Set("Cache-Control", "private, max-age=86400")
	http.ServeContent(w, r, a.Name, time.Time{}, file)
}

func (s *Server) deleteChatAttachment(w http.ResponseWriter, r *http.Request) {
	documentID, attachmentID := r.PathValue("id"), r.PathValue("attachment")
	s.importMu.Lock()
	defer s.importMu.Unlock()
	if !s.activeAttachmentDocument(w, documentID) {
		return
	}
	var hash string
	err := s.Store.DB.QueryRow("DELETE FROM chat_attachments WHERE document_id=? AND id=? AND bound=0 RETURNING sha256", documentID, attachmentID).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		a, err := s.Store.chatAttachment(documentID, attachmentID)
		if err == nil && a.ID != "" {
			fail(w, 409, "已发送的聊天附件不能单独删除")
		} else {
			fail(w, 404, "聊天附件不存在")
		}
		return
	}
	if err != nil {
		fail(w, 500, "无法删除聊天附件")
		return
	}
	if hash != "" {
		s.Store.cleanupAttachmentFile(hash)
	}
	w.WriteHeader(http.StatusNoContent)
}

var errMissingChatAttachment = errors.New("聊天附件已移除，请重新添加")

// The message and its uploaded attachments become durable together.
func (s *Store) insertMessage(m Message, body []byte) error {
	if m.AttachmentContextStart == nil {
		_, err := s.DB.Exec("INSERT INTO messages VALUES(?,?,?,?)", m.ID, m.DocumentID, string(body), m.CreatedAt)
		return err
	}
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, a := range m.Attachments {
		if chatAttachmentKind(a.ID) == "" {
			continue
		}
		result, err := tx.Exec("UPDATE chat_attachments SET bound=1 WHERE document_id=? AND id=?", m.DocumentID, a.ID)
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if count != 1 {
			return errMissingChatAttachment
		}
	}
	if _, err = tx.Exec("INSERT INTO messages VALUES(?,?,?,?)", m.ID, m.DocumentID, string(body), m.CreatedAt); err != nil {
		return err
	}
	return tx.Commit()
}
