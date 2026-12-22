sub initControls()
    initPlaybackTools()
    m.settings = m.top.findNode("settings")
    m.options = m.top.findNode("options")
    m.playbar = m.top.findNode("playbar")
    m.toggle = m.top.findNode("toggle")
    m.time = m.top.findNode("time")
    m.bar = m.top.findNode("bar")
    m.hide = m.top.findNode("hide")
    m.hide.observeField("fire", "hideControls")
    m.options.observeField("itemSelected", "applyChoice")
end sub

function clockText(seconds as float) as string
    hours = int(seconds / 3600)
    minutes = int(seconds / 60) mod 60
    suffix = ":" + right("0" + (int(seconds) mod 60).toStr(), 2)
    if hours = 0 then return minutes.toStr() + suffix
    return hours.toStr() + ":" + right("0" + minutes.toStr(), 2) + suffix
end function

sub positionChanged()
    if not m.player.visible then return
    checkResume()
    ready = m.player.state = "playing" or m.player.state = "paused"
    if m.pauseAt <> invalid and ready and abs(m.player.position - m.pauseAt) < 2
        m.pauseAt = invalid
        m.player.control = "pause"
    end if
    nowPlaying = snapshot()
    promptAt(nowPlaying.time, nowPlaying.duration)
    if not m.playbar.visible or not m.player.visible then return
    m.time.text = clockText(nowPlaying.time)
    m.bar.width = 0
    if nowPlaying.duration > 0
        m.time.text += " / " + clockText(nowPlaying.duration)
        m.bar.width = int(1144 * nowPlaying.time / nowPlaying.duration)
    end if
end sub

sub showControls()
    if m.settings.visible then return
    m.playbar.visible = true
    m.hide.control = "stop"
    if m.player.state = "playing"
        m.toggle.text = "OK   Pause"
        m.hide.control = "start"
    else if m.player.state = "paused"
        m.toggle.text = "OK   Play"
    else
        m.toggle.text = "Loading…"
    end if
    positionChanged()
end sub

sub hideControls()
    if m.player.state = "playing" then m.playbar.visible = false
end sub

sub seekTo(seconds as float)
    if seconds < 0 then seconds = 0
    if m.stream.duration > 0 and seconds > m.stream.duration then seconds = m.stream.duration
    if seconds < m.stream.offset or (m.stream.growing = true and seconds > m.stream.offset + m.player.duration)
        restartAt(seconds, {forceConversion: m.stream.mode = "hls"})
        return
    end if
    previewAt(seconds)
    m.resumeAt = 0
    paused = m.holdPause or m.player.state = "paused"
    m.player.autoPlayAfterSeek = not paused
    m.pauseAt = invalid
    if paused then m.pauseAt = seconds - m.stream.offset
    m.player.seek = seconds - m.stream.offset
    showControls()
end sub

function videoKey(key as string) as boolean
    m.streak = 0
    if promptAction(key) then return true
    if m.settings.visible
        if key = "back"
            if m.optionsHeading.text = "Playback options" then closeOptions() else openOptions()
        end if
        return true
    end if
    if key = "back"
        finishVideo("return")
    else if key = "play" or key = "OK"
        m.pauseAt = invalid
        m.holdPause = not (m.holdPause or m.player.state = "paused")
        if m.holdPause then m.player.control = "pause" else m.player.control = "resume"
    else if key = "left" or key = "replay"
        seekTo(snapshot().time - 10)
    else if key = "right"
        seekTo(snapshot().time + 10)
    else if key = "fastforward"
        seekTo(snapshot().time + 30)
    else if key = "rewind"
        seekTo(snapshot().time - 30)
    else if key = "down" or key = "up" or key = "options"
        openOptions()
    else
        return false
    end if
    return true
end function

sub addOption(text as string, action as object, selected = false as boolean)
    node = m.menu.createChild("ContentNode")
    if selected then text += "    ·    Current"
    node.title = text
    m.actions.push(action)
end sub

sub openOptions()
    clearPreview()
    cancelSubtitleRequest()
    if not m.settings.visible then m.paused = m.holdPause or m.player.state = "paused"
    m.optionsHeading.text = "Playback options"
    if not m.paused then m.player.control = "pause"
    m.playbar.visible = false
    m.settings.visible = true
    m.prompt.visible = false
    m.menu = createObject("roSGNode", "ContentNode")
    m.actions = []
    addOption("Return to video", {kind: "close"})
    if m.stream.next <> invalid then addOption("Next    " + m.stream.next.label, {kind: "next"})
    for each segment in m.stream.segments
        if segment.start <= m.last and m.last < segment.end
            addOption("Skip " + segment.kind, {kind: "seek", time: segment.end})
        end if
    end for
    addOption("Play from beginning", {kind: "seek", time: 0})
    for each track in m.stream.audioTracks
        label = "Audio    " + track.label
        if track.detail <> invalid then label += "   " + track.detail
        addOption(label, {kind: "change", value: {aid: track.id}}, track.selected)
    end for
    if m.stream.subTracks.count() > 0
        addOption("Subtitles    Off", {kind: "change", value: {sid: 0}}, m.stream.sid = 0)
        for each track in m.stream.subTracks
            label = "Subtitles    " + track.label
            if track.detail <> invalid then label += "   " + track.detail
            addOption(label, {kind: "change", value: {sid: track.id}}, track.selected)
        end for
    end if
    if m.stream.subtitleLanguages <> invalid then addOption("Find subtitles", {kind:"languages"})
    for each quality in m.stream.qualities
        addOption("Quality    " + quality.label, {kind: "change", value: {quality: {res: quality.res}}}, m.stream.quality.res = quality.res)
    end for
    if m.stream.mode = "direct" then addOption("Try compatible playback", {kind: "change", value: {forceConversion: true}})
    for each chapter in m.stream.chapters
        addOption(clockText(chapter.time) + "    " + chapter.title, {kind: "seek", time: chapter.time})
    end for
    if m.autoplay then label = "Autoplay    On" else label = "Autoplay    Off"
    addOption(label, {kind:"autoplay"})
    addOption("Sleep timer", {kind:"timers"}, m.sleep <> invalid)
    if m.stream.skipIntro = true then label = "Skip intros automatically    On" else label = "Skip intros automatically    Off"
    addOption(label, {kind:"intro"})
    m.options.content = m.menu
    m.options.jumpToItem = 0
    m.options.setFocus(true)
end sub

sub closeOptions()
    cancelSubtitleRequest()
    m.settings.visible = false
    m.top.setFocus(true)
    if not m.paused then m.player.control = "resume"
    showControls()
end sub

sub restartAt(seconds as float, change as object)
    m.destination = seconds
    m.restartPaused = m.holdPause or m.player.state = "paused" or m.pauseAt <> invalid
    if m.settings.visible then m.restartPaused = m.paused
    m.choice = {aid: m.stream.aid, sid: m.stream.sid, quality: m.stream.quality}
    m.choice.append(change)
    finishVideo("restart")
end sub

sub applyChoice()
    action = m.actions[m.options.itemSelected]
    if action.kind = "languages"
        if m.subRequest = invalid then chooseLanguage()
    else if action.kind = "tracks"
        openOptions()
    else if action.kind = "searchSubs" or action.kind = "saveSub"
        searchTracks(action)
    else if action.kind = "next"
        finishVideo("next")
    else if action.kind = "timers"
        sleepOptions()
    else if action.kind = "sleep"
        m.sleep = invalid
        if action.minutes <> 0 then m.sleep = {minutes:action.minutes, atEnd:action.minutes=-1, started:createObject("roTimespan")}
        closeOptions()
    else if action.kind = "autoplay"
        m.autoplay = not m.autoplay
        closeOptions()
    else if action.kind = "intro"
        m.stream.skipIntro = m.stream.skipIntro <> true
        saveChoice({skipIntro:m.stream.skipIntro})
        closeOptions()
    else if action.kind = "change"
        restartAt(snapshot().time, action.value)
    else
        closeOptions()
        if action.kind = "seek" then seekTo(action.time)
    end if
end sub
