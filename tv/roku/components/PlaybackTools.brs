' Check again on each play in case an HDMI receiver was connected or removed.
function nativeFormats() as object
    result = ["mp4:h264", "mp4:h264:aac"]
    info = createObject("roDeviceInfo")
    tracks = ["aac"]
    for each codec in ["mp3", "ac3", "eac3", "flac", "opus", "vorbis"]
        audio = info.canDecodeAudio({codec: codec})
        if audio <> invalid and audio.result = true then tracks.push(codec)
    end for
    for each containerName in ["mp4", "mkv"]
        for each name in ["h264", "hevc", "vp9", "av1"]
            codec = name
            if name = "h264" then codec = "mpeg4 avc"
            supported = info.canDecodeVideo({codec: codec, container: containerName})
            if supported <> invalid and supported.result = true
                prefix = containerName + ":" + name
                result.push(prefix)
                for each track in tracks
                    result.push(prefix + ":" + track)
                end for
            end if
        end for
    end for
    return result
end function

sub initPlaybackTools()
    m.preview = m.top.findNode("preview")
    m.image = m.top.findNode("previewImage")
    m.caption = m.top.findNode("previewCaption")
    m.previewDelay = m.top.findNode("previewDelay")
    m.previewHide = m.top.findNode("previewHide")
    m.previewSlot = 0
    m.previewDelay.observeField("fire", "fetchPreview")
    m.previewHide.observeField("fire", "clearPreview")
    m.optionsHeading = m.top.findNode("optionsHeading")
end sub

function playbackRequest(route as string, fields as object) as object
    task = createObject("roSGNode", "Request")
    task.route = route
    task.token = m.token
    task.host = m.host
    fields.append({profile:m.profile.id, key:m.key, token:m.stream.token})
    task.body = formatJson(fields)
    return task
end function

sub clearPreview()
    m.preview.visible = false
    m.previewDelay.control = "stop"
    m.previewHide.control = "stop"
    m.image.uri = ""
    m.previewAt = invalid
end sub

sub previewAt(seconds as float)
    clearPreview()
    if m.stream.previews <> true or m.stream.duration <= 0 then return
    m.previewAt = seconds
    m.caption.text = clockText(seconds)
    leftEdge = int(68 + seconds * 1144 / m.stream.duration) - 126
    if leftEdge < 68 then leftEdge = 68
    if leftEdge > 960 then leftEdge = 960
    m.preview.translation = [leftEdge,340]
    m.previewHide.control = "start"
    m.previewDelay.control = "start"
end sub

sub fetchPreview()
    if m.previewAt = invalid or m.previewTask <> invalid or not m.player.visible then return
    m.previewSlot = (m.previewSlot + 1) mod 4
    m.fetching = {time:m.previewAt, token:m.stream.token}
    m.previewTask = playbackRequest("play/preview", {time:m.previewAt})
    m.previewTask.previewSlot = m.previewSlot
    m.previewTask.observeField("reply", "previewReceived")
    m.previewTask.control = "RUN"
end sub

sub previewReceived()
    reply = m.previewTask.reply
    m.previewTask = invalid
    if m.previewAt = invalid or not m.player.visible or m.settings.visible then return
    if m.fetching.time <> m.previewAt or m.fetching.token <> m.stream.token
        fetchPreview()
    else if reply.ok and reply.data.uri <> invalid
        m.image.uri = reply.data.uri
        m.preview.visible = true
    end if
end sub

sub beginPlaybackMenu(title as string, parent = "options" as string)
    if parent = "settings" and m.optionParent <> parent then m.settingsCursor = m.options.itemSelected
    if parent = "queue" then m.queueCursor = m.options.itemSelected
    if parent = "markers" then m.markerCursor = m.options.itemSelected
    m.optionParent = parent
    m.optionsHeading.text = title
    m.menu = createObject("roSGNode", "ContentNode")
    m.actions = []
    label = "Back to playback options"
    if parent = "settings" then label = "Back to settings"
    if parent = "queue" then label = "Back to queue"
    if parent = "markers" then label = "Back to skip markers"
    if parent = "languages" then label = "Change language"
    addOption(label, {kind:"tracks"})
end sub

sub showPlaybackMenu(index = 0 as integer)
    if index < 0 or index >= m.actions.count() then index = 0
    m.options.content = m.menu
    m.options.jumpToItem = index
    m.options.setFocus(true)
end sub

sub chooseLanguage()
    beginPlaybackMenu("Find subtitles")
    index = 1
    for each lang in m.stream.subtitleLanguages
        if lang.code = m.stream.subtitleLanguage then index = m.actions.count()
        addOption(lang.name, {kind:"searchSubs", language:lang.code})
    end for
    showPlaybackMenu(index)
end sub

sub searchTracks(action as object)
    if m.subRequest <> invalid then return
    if action.kind = "searchSubs"
        m.stream.subtitleLanguage = action.language
        m.subRequest = playbackRequest("play/subtitles", {language:action.language})
        m.optionsHeading.text = "Finding subtitles…"
    else
        m.subRequest = playbackRequest("play/subtitles/select", {fileId:action.fileId})
        m.optionsHeading.text = "Saving subtitle…"
    end if
    m.subRequest.observeField("reply", "subtitleReply")
    m.subRequest.control = "RUN"
end sub

sub cancelSubtitleRequest()
    if m.subRequest <> invalid
        m.subRequest.unobserveField("reply")
        m.subRequest.control = "STOP"
        m.subRequest = invalid
    end if
end sub

sub subtitleReply()
    if m.subRequest = invalid then return
    reply = m.subRequest.reply
    m.subRequest = invalid
    if not m.player.visible or not m.settings.visible then return
    if not reply.ok
        beginPlaybackMenu("Subtitles unavailable", "languages")
    else if reply.route = "play/subtitles/select"
        m.subtitleId = reply.data.subtitleId
        if m.library.menus = true then rememberVideoChoice({language:m.stream.subtitleLanguage})
        restartAt(snapshot().time, {sid:invalid})
        return
    else
        beginPlaybackMenu("Select subtitles", "languages")
        if reply.data.results.count() = 0 then m.optionsHeading.text = "No subtitles found"
        for each match in reply.data.results
            text = match.release
            if match.hearingImpaired then text = "SDH   " + text
            if match.hashMatch then text = "Exact match   " + text
            addOption(text, {kind:"saveSub", fileId:match.fileId})
        end for
    end if
    showPlaybackMenu(1)
end sub
